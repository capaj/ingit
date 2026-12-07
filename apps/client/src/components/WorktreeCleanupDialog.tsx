import { useEffect, useRef, useState } from 'react'
import type { WorktreeCleanupCandidate } from '@ingit/rpc-contract'
import { estimateWorktreeCleanup, getWorktreeCleanupCandidates, removeWorktree } from '../api'
import { useAppStore } from '../store'
import { worktreeDisplayName } from '../worktrees'
import './worktree-cleanup.css'

const DAY = 86_400_000
const AGE_PRESETS = [['0', 'Any age'], ['7', 'Older than 1 week'], ['21', 'Older than 3 weeks']] as const
const REMOVAL_KEY = 'worktreeCleanupRemoval'

type Removal = 'trash' | 'delete'

function savedRemoval(): Removal {
  try { return localStorage.getItem(REMOVAL_KEY) === 'delete' ? 'delete' : 'trash' } catch { return 'trash' }
}

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

function formatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let unit = 0
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024
    unit++
  }
  return `${bytes.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[unit]}`
}

function ageLabel(registeredAt: number | null, now: number): string {
  if (registeredAt === null) return 'Unknown'
  const days = Math.floor((now - registeredAt) / DAY)
  if (days < 1) return 'Today'
  return days === 1 ? '1 day ago' : `${days} days ago`
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function WorktreeCleanupButton({ repoId, disabled }: { repoId: string; disabled: boolean }) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="worktree-cleanup-trigger" aria-label="Clean up worktrees"
      title="Clean up worktrees" aria-haspopup="dialog" disabled={disabled} onClick={() => setOpen(true)}>
      <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <g transform="rotate(35 12 12)">
          <path d="M12 2v10" strokeWidth="2.4" />
          <path d="M9 11.5h6l2.3 8.7a15 15 0 0 1-10.6 0L9 11.5Zm-.8 3.2h7.6m-5 2-.7 3.8m3-3.8.5 3.8" />
        </g>
      </svg>
    </button>
    {open && <WorktreeCleanupDialog repoId={repoId} onClose={() => setOpen(false)} />}
  </>
}

function WorktreeCleanupDialog({ repoId, onClose }: { repoId: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const selectAll = useRef<HTMLInputElement>(null)
  const daysInput = useRef<HTMLInputElement>(null)
  const [revision, setRevision] = useState(0)
  const [candidates, setCandidates] = useState<WorktreeCleanupCandidate[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [now, setNow] = useState(Date.now)
  const [daysText, setDaysText] = useState('0')
  const [customAge, setCustomAge] = useState(false)
  const [removal, setRemoval] = useState(savedRemoval)
  const [selected, setSelected] = useState(new Set<string>())
  const [estimate, setEstimate] = useState<{ selection: Set<string>; bytes?: number; error?: string } | null>(null)
  const [progress, setProgress] = useState('')
  const [outcome, setOutcome] = useState('')

  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    getWorktreeCleanupCandidates(repoId, controller.signal).then((rows) => {
      if (controller.signal.aborted) return
      setNow(Date.now())
      setCandidates(rows.sort((a, b) => (a.registeredAt ?? Infinity) - (b.registeredAt ?? Infinity)))
    }).catch((err) => {
      if (!controller.signal.aborted) setLoadError(errorText(err))
    })
    return () => controller.abort()
  }, [repoId, revision])

  useEffect(() => {
    if (!selected.size) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const bytes = await estimateWorktreeCleanup(repoId, [...selected], controller.signal)
        if (!controller.signal.aborted) setEstimate({ selection: selected, bytes })
      } catch (err) {
        if (!controller.signal.aborted) setEstimate({ selection: selected, error: errorText(err) })
      }
    }, 180)
    return () => { clearTimeout(timer); controller.abort() }
  }, [repoId, selected])

  const days = Number(daysText)
  const validAge = daysText.trim() !== '' && Number.isSafeInteger(days) && days >= 0
  const agePreset = !customAge && AGE_PRESETS.some(([value]) => value === daysText) ? daysText : 'custom'
  const visible = (candidates ?? []).filter((row) => validAge && (days === 0
    || (row.registeredAt !== null && row.registeredAt < now - days * DAY)))
  const eligible = visible.filter((row) => !row.blockedReason)
  // Select all never picks a checkout whose changes the removal would take with it.
  const clean = eligible.filter((row) => !row.dirty)
  const allChecked = clean.length > 0 && clean.every((row) => selected.has(row.path))
  const dirtySelected = eligible.filter((row) => row.dirty && selected.has(row.path)).length
  const currentEstimate = estimate?.selection === selected ? estimate : null
  const space = !selected.size ? '0 B' : !currentEstimate ? 'Estimating…'
    : currentEstimate.bytes === undefined ? 'Unavailable' : formatBytes(currentEstimate.bytes)

  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = selected.size > 0 && !allChecked
  }, [selected, allChecked])

  function refresh() {
    setSelected(new Set())
    setCandidates(null)
    setLoadError('')
    setOutcome('')
    setRevision((value) => value + 1)
  }

  function dismiss() {
    if (progress) return
    dialog.current?.close()
    onClose()
  }

  async function removeSelected() {
    if (progress || !selected.size || !currentEstimate) return
    const targets = eligible.filter((row) => selected.has(row.path))
    const moveToTrash = removal === 'trash'
    const removed = new Set<string>()
    const failures = new Map<string, string>()
    setOutcome('')
    for (const [index, row] of targets.entries()) {
      if (useAppStore.getState().repoId !== repoId) return
      setProgress(`${moveToTrash ? 'Moving' : 'Deleting'} ${index + 1} of ${targets.length}…`)
      try {
        const result = await removeWorktree(repoId, row.path, false, {
          registeredAt: row.registeredAt!, branchRef: row.branchRef, headSha: row.headSha,
        }, { allowUncommittedChanges: row.dirty, moveToTrash })
        removed.add(row.path)
        if (useAppStore.getState().repoId === repoId) useAppStore.setState({ worktrees: result.worktrees })
      } catch (err) {
        failures.set(row.path, errorText(err))
      }
    }
    setCandidates((rows) => (rows ?? []).filter((row) => !removed.has(row.path)).map((row) =>
      failures.has(row.path) ? { ...row, blockedReason: failures.get(row.path)! } : row))
    setSelected(new Set())
    setProgress('')
    const noun = targets.length === 1 ? 'worktree' : 'worktrees'
    const freed = currentEstimate.bytes === undefined ? '' : ` About ${formatBytes(currentEstimate.bytes)} freed.`
    const count = failures.size ? `${removed.size} of ${targets.length}` : String(removed.size)
    setOutcome(moveToTrash
      ? `Moved ${count} ${noun} to the trash.`
      : `Deleted ${count} ${noun}.${failures.size ? '' : freed}`)
    if (useAppStore.getState().repoId === repoId) void useAppStore.getState().reloadFromServer()
  }

  return (
    <dialog ref={dialog} className="worktree-cleanup" aria-labelledby="worktree-cleanup-title"
      onCancel={(event) => { event.preventDefault(); dismiss() }}>
      <header>
        <h2 id="worktree-cleanup-title">Clean up worktrees</h2>
        <p>Remove selected checkout directories, including ignored files. Git keeps their branches.</p>
      </header>
      <div className="cleanup-filters">
        <label>Age <select value={agePreset} disabled={!!progress} onChange={(event) => {
          const value = event.target.value
          setCustomAge(value === 'custom')
          if (value === 'custom') {
            daysInput.current?.select()
            return
          }
          setDaysText(value)
          setSelected(new Set())
        }}>
          {AGE_PRESETS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          <option value="custom">Custom age…</option>
        </select></label>
        <label>Older than <input ref={daysInput} type="number" aria-label="Minimum age in days"
          min="0" step="1" value={daysText} disabled={!!progress} onChange={(event) => {
            setDaysText(event.target.value)
            setCustomAge(false)
            setSelected(new Set())
          }} /> days</label>
        <button type="button" className="cleanup-refresh" onClick={refresh}
          disabled={!!progress || (!candidates && !loadError)}>Refresh</button>
      </div>
      <div className="cleanup-list-heading">
        <label title={clean.length < eligible.length ? 'Tick worktrees with uncommitted changes one by one' : undefined}>
          <input ref={selectAll} type="checkbox" checked={allChecked} disabled={!clean.length || !!progress}
            onChange={() => setSelected(allChecked ? new Set()
              : new Set([...selected, ...clean.map((row) => row.path)]))} />
          Select all{clean.length < eligible.length && ' clean'}{clean.length > 0 && ` (${clean.length})`}
        </label>
        <span title="When Git wrote this checkout’s .git link">Linked</span>
      </div>
      <div className="cleanup-rows">
        {loadError ? <p className="cleanup-error" role="alert">{loadError}</p>
          : !candidates ? <p role="status">Checking linked worktrees…</p>
          : !validAge ? <p>Enter a whole number of days greater than zero.</p>
          : !visible.length ? <p>{candidates.length ? 'No worktrees match this age.' : 'No linked worktrees to clean up.'}</p>
          : visible.map((row) => (
            <label key={row.path} className="cleanup-row" data-blocked={!!row.blockedReason} data-dirty={row.dirty}>
              <input type="checkbox" aria-label={`Select ${worktreeDisplayName(row)} at ${row.path}`}
                checked={selected.has(row.path)} disabled={!!row.blockedReason || !!progress}
                onChange={(event) => {
                  const next = new Set(selected)
                  if (event.target.checked) next.add(row.path)
                  else next.delete(row.path)
                  setSelected(next)
                }} />
              <span className="cleanup-checkout">
                <strong title={worktreeDisplayName(row)}>{worktreeDisplayName(row)}</strong>
                <span className="cleanup-path" title={row.path}>{row.path}</span>
                {(row.blockedReason || row.dirty) && <span className="cleanup-reason">
                  {row.blockedReason ?? 'Uncommitted changes'}
                </span>}
              </span>
              <span className="cleanup-age" title={row.registeredAt === null ? undefined : new Date(row.registeredAt).toLocaleString()}>
                {ageLabel(row.registeredAt, now)}
              </span>
            </label>
          ))}
      </div>
      <footer>
        <div className="cleanup-summary" aria-live="polite">
          <span>{selected.size} selected</span>
          <span>{removal === 'trash' ? 'Size to move to trash' : 'Estimated space to free'} <strong>{space}</strong></span>
        </div>
        {dirtySelected > 0 && <p className="cleanup-warning" data-removal={removal}>
          {plural(dirtySelected, 'selected worktree')} {dirtySelected === 1 ? 'has' : 'have'} uncommitted changes.
          {removal === 'trash' ? ' You can restore them from the trash.' : ' Deleting permanently discards them.'}
        </p>}
        {currentEstimate?.error && <p className="cleanup-error" role="alert">{currentEstimate.error}</p>}
        {outcome && <p role="status">{outcome}</p>}
        <div className="cleanup-actions">
          <label className="cleanup-removal">Removal <select value={removal} disabled={!!progress}
            onChange={(event) => {
              const value = event.target.value as Removal
              setRemoval(value)
              try { localStorage.setItem(REMOVAL_KEY, value) } catch {}
            }}>
            <option value="trash">Move to trash</option>
            <option value="delete">Delete permanently (rm -rf)</option>
          </select></label>
          <button type="button" disabled={!!progress} onClick={dismiss}>Close</button>
          <button type="button" className="cleanup-remove" data-removal={removal}
            disabled={!selected.size || !currentEstimate || !!progress} onClick={() => { void removeSelected() }}>
            {progress || (removal === 'trash'
              ? `Move ${selected.size ? plural(selected.size, 'worktree') : 'selected'} to trash`
              : `Delete ${selected.size ? plural(selected.size, 'worktree') : 'selected'}`)}
          </button>
        </div>
      </footer>
    </dialog>
  )
}
