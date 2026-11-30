import type { GitCommandEvent } from '@ingit/rpc-contract'

export interface CheckoutAnchor {
  view: 'history' | 'reflog'
  x: number
  y: number
  width: number
}

export interface CheckoutOutput {
  target: string
  anchor?: CheckoutAnchor
  status: 'running' | 'refreshing' | 'succeeded' | 'failed' | 'unconfirmed' | 'refresh-failed'
  text: string
}

const MAX_OUTPUT = 64 * 1024

function quoteArgument(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`
}

function limitOutput(text: string): string {
  return text.length <= MAX_OUTPUT ? text : `…\n${text.slice(-MAX_OUTPUT)}`
}

export function appendCheckoutLine(output: string, line: string): string {
  const separator = output && !output.endsWith('\n') ? '\n' : ''
  return limitOutput(`${output}${separator}${line}\n`)
}

export function appendCheckoutOutput(output: string, event: GitCommandEvent): string {
  if (event.type === 'output') return limitOutput(output + event.text)
  return appendCheckoutLine(output, `$ git ${event.args.map(quoteArgument).join(' ')}`)
}
