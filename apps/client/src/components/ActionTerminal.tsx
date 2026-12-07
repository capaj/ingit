import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ActionAnchor, ActionOutput } from '../action-output'
import { useAppStore } from '../store'
import './action-terminal.css'

const TERMINAL_WIDTH = 352
/** How long a successful action's output stays visible before the terminal closes itself. */
const AUTO_CLOSE_MS = 1500
const STATUS: Record<ActionOutput['status'], string> = {
  running: 'Running',
  refreshing: 'Refreshing graph…',
  succeeded: 'Done',
  failed: 'Failed',
  unconfirmed: 'Result unknown',
  'refresh-failed': 'Done · refresh failed',
}

/** Capture the button before selection, virtualization or a confirmation dialog removes it. */
export function getActionAnchor(button: HTMLButtonElement): ActionAnchor | undefined {
  const origin = button.ownerDocument.querySelector<HTMLElement>('[data-action-origin]')
  const viewport = origin?.parentElement
  const view = origin?.dataset.actionOrigin
  if (!origin || !viewport || (view !== 'history' && view !== 'reflog')) return

  const graph = origin.getBoundingClientRect()
  const scale = graph.width / origin.offsetWidth
  if (!Number.isFinite(scale) || scale <= 0 || viewport.clientWidth <= 16) return
  const bounds = viewport.getBoundingClientRect()
  const trigger = button.getBoundingClientRect()
  const width = Math.min(TERMINAL_WIDTH, viewport.clientWidth - 16)
  const left = Math.max(bounds.left + 8, Math.min(trigger.left, bounds.left + viewport.clientWidth - width - 8))
  return { view, x: (left - graph.left) / scale, y: (trigger.bottom + 6 - graph.top) / scale, width }
}

export async function checkoutAt(anchor: ActionAnchor | undefined, sha: string, refName?: string) {
  const { checkoutSha, pendingMutation, showError } = useAppStore.getState()
  try {
    await checkoutSha(sha, { refName, anchor })
  } catch (error) {
    // The terminal already contains Git's error and any subsequent stash recovery.
    if (!anchor || pendingMutation) showError('Checkout failed', error)
  }
}

export function ActionTerminal({
  view, zoom = 1, translateX = 0, translateY = 0, transition,
}: {
  view: ActionAnchor['view']
  zoom?: number
  translateX?: number
  translateY?: number
  transition?: string
}) {
  const output = useAppStore((s) => s.actionOutput?.anchor?.view === view ? s.actionOutput : null)
  const dismiss = useAppStore((s) => s.dismissActionOutput)
  const anchor = output?.anchor
  const title = output && [output.label, output.target].filter(Boolean).join(' ')
  const status = output && (output.label === 'Checkout' && output.status === 'succeeded' ? 'Checked out' : STATUS[output.status])
  const panel = useRef<HTMLElement>(null)
  const log = useRef<HTMLPreElement>(null)
  const follow = useRef(true)
  // Hovering or focusing the terminal keeps it open so the output can be read.
  const [held, setHeld] = useState(false)
  const succeeded = output?.status === 'succeeded'

  useEffect(() => setHeld(false), [anchor])

  useEffect(() => {
    if (!succeeded || held || !anchor) return
    const timer = setTimeout(() => {
      if (useAppStore.getState().actionOutput?.anchor === anchor) dismiss()
    }, AUTO_CLOSE_MS)
    return () => clearTimeout(timer)
  }, [succeeded, held, anchor, dismiss])

  useLayoutEffect(() => {
    follow.current = true
    const viewport = panel.current?.parentElement?.parentElement
    if (!panel.current || !viewport) return
    const bounds = viewport.getBoundingClientRect()
    const rect = panel.current.getBoundingClientRect()
    if (rect.top <= bounds.bottom + 6 && rect.bottom > bounds.bottom) {
      viewport.scrollTop += rect.bottom - bounds.bottom + 6
    }
  }, [anchor])

  useLayoutEffect(() => {
    if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight
  }, [anchor, output?.text])

  return (
    <div
      data-action-origin={view}
      className="action-origin"
      style={{ transform: `translate(${translateX}px, ${translateY}px) scale(${zoom})`, transition }}
    >
      {output && anchor && (
        <section
          ref={panel}
          aria-label={`${output.label} terminal`}
          className="action-terminal"
          data-status={output.status}
          style={{ left: anchor.x, top: anchor.y, width: anchor.width, transform: `scale(${1 / zoom})` }}
          onClick={(event) => event.stopPropagation()}
          onPointerEnter={() => setHeld(true)}
          onPointerLeave={() => setHeld(false)}
          onFocus={() => setHeld(true)}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setHeld(false)
          }}
        >
          <header>
            <span className="action-prompt" aria-hidden="true">❯_</span>
            <strong title={title ?? undefined}>{title}</strong>
            <span className="action-status" role="status">{status}</span>
            <button type="button" aria-label="Close action terminal" onClick={dismiss}>×</button>
          </header>
          <pre
            ref={log}
            role="log"
            aria-label={`${output.label} output`}
            tabIndex={0}
            onScroll={({ currentTarget: el }) => {
              follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 2
            }}
          >{output.text.replace(/\r\n?|\0/g, '\n') || (output.status === 'running' ? 'Waiting for Git…' : status)}</pre>
        </section>
      )}
    </div>
  )
}
