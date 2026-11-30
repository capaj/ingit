import { useLayoutEffect, useRef } from 'react'
import type { CheckoutAnchor, CheckoutOutput } from '../checkout-output'
import { useAppStore } from '../store'
import './checkout-terminal.css'

const TERMINAL_WIDTH = 352
const STATUS: Record<CheckoutOutput['status'], string> = {
  running: 'Running',
  refreshing: 'Refreshing graph…',
  succeeded: 'Checked out',
  failed: 'Failed',
  unconfirmed: 'Result unknown',
  'refresh-failed': 'Checked out · refresh failed',
}

/** Capture the button before selection, virtualization or a confirmation dialog removes it. */
export function getCheckoutAnchor(button: HTMLButtonElement): CheckoutAnchor | undefined {
  const origin = button.ownerDocument.querySelector<HTMLElement>('[data-checkout-origin]')
  const viewport = origin?.parentElement
  const view = origin?.dataset.checkoutOrigin
  if (!origin || !viewport || (view !== 'history' && view !== 'reflog')) return

  const graph = origin.getBoundingClientRect()
  const scale = graph.width / origin.offsetWidth
  const bounds = viewport.getBoundingClientRect()
  const trigger = button.getBoundingClientRect()
  const width = Math.min(TERMINAL_WIDTH, viewport.clientWidth - 16)
  const left = Math.max(bounds.left + 8, Math.min(trigger.left, bounds.left + viewport.clientWidth - width - 8))
  return { view, x: (left - graph.left) / scale, y: (trigger.bottom + 6 - graph.top) / scale, width }
}

export async function checkoutAt(anchor: CheckoutAnchor | undefined, sha: string, refName?: string) {
  const { checkoutSha, pendingMutation, showError } = useAppStore.getState()
  try {
    await checkoutSha(sha, { refName, anchor })
  } catch (error) {
    // The terminal already contains Git's error and any subsequent stash recovery.
    if (!anchor || pendingMutation) showError('Checkout failed', error)
  }
}

export function CheckoutTerminal({
  view, zoom = 1, translateX = 0, translateY = 0, transition,
}: {
  view: CheckoutAnchor['view']
  zoom?: number
  translateX?: number
  translateY?: number
  transition?: string
}) {
  const output = useAppStore((s) => s.checkoutOutput?.anchor?.view === view ? s.checkoutOutput : null)
  const dismiss = useAppStore((s) => s.dismissCheckoutOutput)
  const anchor = output?.anchor
  const panel = useRef<HTMLElement>(null)
  const log = useRef<HTMLPreElement>(null)
  const follow = useRef(true)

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
      data-checkout-origin={view}
      className="checkout-origin"
      style={{ transform: `translate(${translateX}px, ${translateY}px) scale(${zoom})`, transition }}
    >
      {output && anchor && (
        <section
          ref={panel}
          aria-label="Checkout terminal"
          className="checkout-terminal"
          data-status={output.status}
          style={{ left: anchor.x, top: anchor.y, width: anchor.width, transform: `scale(${1 / zoom})` }}
          onClick={(event) => event.stopPropagation()}
        >
          <header>
            <span className="checkout-prompt" aria-hidden="true">❯_</span>
            <strong title={output.target}>{output.target}</strong>
            <span className="checkout-status" role="status">{STATUS[output.status]}</span>
            <button type="button" aria-label="Close checkout terminal" onClick={dismiss}>×</button>
          </header>
          <pre
            ref={log}
            role="log"
            aria-label="Checkout output"
            tabIndex={0}
            onScroll={({ currentTarget: el }) => {
              follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 2
            }}
          >{output.text.replace(/\r\n?/g, '\n') || `Starting checkout of ${output.target}…`}</pre>
        </section>
      )}
    </div>
  )
}
