import { useEffect, useRef, useState } from 'react'
import type { AgentSession } from '@ingit/rpc-contract'
import { useAppStore } from '../store'
import {
  useAgentSessions,
  dedupeAgentSessions,
  agentSessionKindLabel,
} from '../useAgentSessions'
import { AgentIcon } from './AgentIcon'

function dirName(path: string): string {
  const parts = path.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? path
}

function pillLabel(sessions: AgentSession[]): string {
  const agents = new Set(sessions.map((s) => s.agent))
  const base = agents.size > 1
    ? `Agents ×${sessions.length}`
    : `${sessions[0]!.agent[0]!.toUpperCase()}${sessions[0]!.agent.slice(1)} ×${sessions.length}`
  const working = sessions.filter((s) => s.busy).length
  return working > 0 ? `${base} · ${working} working` : base
}

export function AgentSessions() {
  const { sessions, capabilities, focusingPid, installing, focus, install, canInstallWindowCalls } =
    useAgentSessions()
  const [open, setOpen] = useState(false)
  // Sessions outside the open repo hide behind a collapse until requested.
  // Remembered across dropdown reopens and page reloads.
  const [showAll, setShowAllState] = useState(() => {
    try { return localStorage.getItem('agentSessionsShowAll') === 'true' } catch { return false }
  })
  const setShowAll = (value: boolean) => {
    try { localStorage.setItem('agentSessionsShowAll', String(value)) } catch {}
    setShowAllState(value)
  }
  // Viewport anchor for the dropdown. The header bar clips overflow, so the
  // menu renders position:fixed and needs the pill's rect to attach to.
  const [anchor, setAnchor] = useState<{ top: number; right: number } | null>(null)
  const repoPath = useAppStore((s) => s.repoPath)
  const worktrees = useAppStore((s) => s.worktrees)
  const openRepoByPath = useAppStore((s) => s.openRepoByPath)
  const rootRef = useRef<HTMLDivElement>(null)

  // Close the dropdown on any outside click.
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    return () => window.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  const handleFocus = async (session: AgentSession) => {
    if (await focus(session)) setOpen(false)
  }

  const handleSwitchRepo = (session: AgentSession) => {
    if (!session.gitRoot || session.gitRoot === repoPath) return
    setOpen(false)
    void openRepoByPath(session.gitRoot)
  }

  if (sessions.length === 0) return null

  const deduped = dedupeAgentSessions(sessions)

  const repoPaths = new Set(repoPath ? [repoPath, ...worktrees.map((worktree) => worktree.path)] : [])
  const belongsToRepo = (s: AgentSession) => repoPaths.has(s.cwd) || (s.gitRoot !== null && repoPaths.has(s.gitRoot))
  const inThisRepo = deduped.filter(belongsToRepo)
  const elsewhere = deduped.filter((s) => !belongsToRepo(s))
  // With no repo open there's nothing to scope to — show everything.
  const visible = repoPath === null || showAll ? [...inThisRepo, ...elsewhere] : inThisRepo
  const hiddenCount = repoPath !== null && !showAll ? elsewhere.length : 0

  const handlePillClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    setAnchor({ top: rect.bottom + 4, right: window.innerWidth - rect.right })
    setOpen((v) => !v)
  }

  return (
    <div ref={rootRef} style={{ position: 'relative', flexShrink: 0 }}>
      <button
        onClick={handlePillClick}
        title={`${sessions.length} agent session${sessions.length === 1 ? '' : 's'} running`}
        aria-label="Agent sessions"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 5,
          padding: '4px 10px',
          borderRadius: 4,
          border: `1px solid ${inThisRepo.length > 0 ? '#a6e3a155' : '#313244'}`,
          background: inThisRepo.length > 0 ? '#a6e3a115' : 'transparent',
          color: inThisRepo.length > 0 ? '#a6e3a1' : '#6c7086',
          fontSize: 11,
          cursor: 'pointer',
        }}
      >
        {[...new Set(sessions.map((s) => s.agent))].map((agent) => (
          <AgentIcon
            key={agent}
            agent={agent}
            size={12}
            busy={sessions.some((s) => s.agent === agent && s.busy)}
          />
        ))}
        {pillLabel(sessions)}
      </button>

      {open && anchor && (
        <div
          style={{
            position: 'fixed',
            top: anchor.top,
            right: anchor.right,
            width: 480,
            maxWidth: 'calc(100vw - 16px)',
            maxHeight: 320,
            overflowY: 'auto',
            background: '#181825',
            border: '1px solid #313244',
            borderRadius: 6,
            boxShadow: '0 8px 24px #00000088',
            zIndex: 100,
            padding: 4,
          }}
        >
          {canInstallWindowCalls && (
            <div style={{ padding: '8px 8px 10px', borderBottom: '1px solid #313244', marginBottom: 4 }}>
              <div style={{ color: '#a6adc8', fontSize: 11, marginBottom: 6, lineHeight: 1.4 }}>
                Focusing terminal windows needs the “Activate Window By Title” GNOME&nbsp;Shell extension.
              </div>
              <button
                onClick={() => void install()}
                disabled={installing}
                style={{
                  padding: '4px 10px',
                  borderRadius: 4,
                  border: '1px solid #89b4fa55',
                  background: '#89b4fa20',
                  color: installing ? '#45475a' : '#89b4fa',
                  fontSize: 11,
                  cursor: installing ? 'default' : 'pointer',
                }}
              >
                {installing ? 'Waiting for GNOME confirmation…' : 'Install extension'}
              </button>
            </div>
          )}
          {visible.length === 0 && (
            <div style={{ padding: '8px', color: '#585b70', fontSize: 11 }}>
              No agents running in this repository
            </div>
          )}
          {visible.map((session) => {
            const current = repoPath !== null
              && (session.gitRoot === repoPath || session.cwd === repoPath)
            const canSwitchRepo = session.gitRoot !== null && !current
            const focusDisabled = !session.focusable
            const focusTitle = focusDisabled
              ? session.kind === 'terminal'
                ? capabilities?.displayServer === 'wayland'
                  ? "Can't focus terminal windows on Wayland — install the 'Activate Window By Title' GNOME Shell extension"
                  : 'Can\'t focus terminal windows — install wmctrl'
                : 'This session has no window to focus'
              : `Focus ${session.agent} window · ${agentSessionKindLabel(session)} (pid ${session.pid})`
            return (
              <div
                key={`${session.pid}:${session.cwd}`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  width: '100%',
                  borderRadius: 4,
                  background: 'transparent',
                  opacity: focusingPid !== null && focusingPid !== session.pid ? 0.5 : 1,
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = '#31324466' }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
              >
                <button
                  onClick={() => handleSwitchRepo(session)}
                  disabled={!canSwitchRepo}
                  title={
                    current
                      ? `${session.cwd} · currently open repository`
                      : session.gitRoot
                        ? `Switch to ${session.gitRoot}`
                        : `${session.cwd} · not inside a Git repository`
                  }
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    flex: 1,
                    minWidth: 0,
                    padding: '6px 8px',
                    border: 'none',
                    background: 'transparent',
                    color: '#a6adc8',
                    fontSize: 11,
                    textAlign: 'left',
                    cursor: canSwitchRepo ? 'pointer' : 'default',
                  }}
                >
                  <span style={{ flexShrink: 0, display: 'inline-flex' }}>
                    <AgentIcon agent={session.agent} size={13} busy={session.busy ?? false} />
                  </span>
                  <span style={{ flexShrink: 0, fontFamily: 'monospace' }}>
                    {dirName(session.cwd)}{session.count > 1 ? ` ×${session.count}` : ''}
                  </span>
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      flex: 1,
                      color: '#7f849c',
                      textAlign: 'right',
                    }}
                  >
                    {session.title ?? agentSessionKindLabel(session)}
                  </span>
                  {session.busy && (
                    <span style={{ flexShrink: 0, color: '#f9e2af', fontSize: 10 }}>working</span>
                  )}
                  {current && (
                    <span style={{ flexShrink: 0, color: '#a6e3a1', fontSize: 10 }}>this repo</span>
                  )}
                </button>
                <button
                  onClick={() => !focusDisabled && void handleFocus(session)}
                  disabled={focusDisabled || focusingPid !== null}
                  title={focusTitle}
                  style={{
                    flexShrink: 0,
                    marginRight: 6,
                    padding: '3px 7px',
                    border: '1px solid #89b4fa55',
                    borderRadius: 4,
                    background: '#89b4fa18',
                    color: focusDisabled ? '#45475a' : '#89b4fa',
                    fontSize: 10,
                    cursor: focusDisabled || focusingPid !== null ? 'default' : 'pointer',
                  }}
                >
                  {focusingPid === session.pid ? 'Focusing…' : 'Focus on window'}
                </button>
              </div>
            )
          })}
          {hiddenCount > 0 && (
            <button
              onClick={() => setShowAll(true)}
              style={{
                display: 'block',
                width: '100%',
                padding: '6px 8px',
                marginTop: visible.length > 0 ? 2 : 0,
                border: 'none',
                borderTop: visible.length > 0 ? '1px solid #313244' : 'none',
                background: 'transparent',
                color: '#6c7086',
                fontSize: 11,
                textAlign: 'left',
                cursor: 'pointer',
              }}
            >
              ▸ Show {hiddenCount} agent{hiddenCount === 1 ? '' : 's'} in other repositories
            </button>
          )}
          {repoPath !== null && showAll && elsewhere.length > 0 && (
            <button
              onClick={() => setShowAll(false)}
              style={{
                display: 'block',
                width: '100%',
                padding: '6px 8px',
                border: 'none',
                borderTop: '1px solid #313244',
                background: 'transparent',
                color: '#6c7086',
                fontSize: 11,
                textAlign: 'left',
                cursor: 'pointer',
              }}
            >
              ▾ Hide agents in other repositories
            </button>
          )}
        </div>
      )}
    </div>
  )
}
