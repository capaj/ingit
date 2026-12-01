import type { GitCommandEvent } from '@ingit/rpc-contract'

export interface ActionAnchor {
  view: 'history' | 'reflog'
  x: number
  y: number
  width: number
}

export interface ActionOutput {
  label: string
  target: string
  anchor?: ActionAnchor
  status: 'running' | 'refreshing' | 'succeeded' | 'failed' | 'unconfirmed' | 'refresh-failed'
  text: string
}

const MAX_OUTPUT = 64 * 1024
const KEEP_START = 8 * 1024
const OMITTED = '\n… output omitted …\n'

function quoteArgument(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`
}

function limitOutput(text: string): string {
  if (text.length <= MAX_OUTPUT) return text
  // Keep the initiating command visible even after a noisy hook or transfer.
  return text.slice(0, KEEP_START) + OMITTED + text.slice(-(MAX_OUTPUT - KEEP_START - OMITTED.length))
}

export function appendActionLine(output: string, line: string): string {
  const separator = output && !output.endsWith('\n') ? '\n' : ''
  return limitOutput(`${output}${separator}${line}\n`)
}

export function appendActionOutput(output: string, event: GitCommandEvent): string {
  if (event.type === 'output') return limitOutput(output + event.text)
  return appendActionLine(output, `$ git ${event.args.map(quoteArgument).join(' ')}`)
}
