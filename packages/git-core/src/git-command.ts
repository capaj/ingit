import type { GitCommandEvent } from '@ingit/rpc-contract'
import { createAbortError, readStreamText } from './bun-process.js'

export class GitCommandError extends Error {
  readonly code: number
  readonly stderr: string
  readonly stdout: string
  readonly args: string[]

  constructor(args: string[], code: number, stderr: string, stdout = '') {
    super(`git ${args.join(' ')} exited with code ${code}: ${stderr.trim()}`)
    this.name = 'GitCommandError'
    this.code = code
    this.stderr = stderr
    this.stdout = stdout
    this.args = args
  }
}

/** True when Git rejected a push because updating the remote would not fast-forward. */
export function isNonFastForwardPushRejection(output: string): boolean {
  return /\bnon-fast-forward\b|\bfetch first\b|tip of your current branch is behind/i.test(output)
}

export interface GitRunResult {
  stdout: string
  stderr: string
  code: number
}

export interface GitRunOptions {
  timeout?: number
  signal?: AbortSignal
  onProgress?: (event: GitCommandEvent) => void
  /**
   * Non-zero exit codes to treat as success (e.g. `git diff --no-index`
   * exits 1 when the files differ).
   */
  okCodes?: number[]
  /**
   * Extra environment variables layered over the server's own (e.g.
   * `GIT_EDITOR=true` so `rebase --continue` never opens an editor).
   */
  env?: Record<string, string>
}

export function runGit(
  args: string[],
  cwd: string,
  opts: GitRunOptions = {},
): Promise<GitRunResult> {
  return runGitWithBun(args, cwd, opts)
}

async function runGitWithBun(
  args: string[],
  cwd: string,
  opts: GitRunOptions,
): Promise<GitRunResult> {
  const { timeout = 30000, signal, onProgress } = opts

  if (signal?.aborted) {
    throw createAbortError()
  }

  onProgress?.({ type: 'command', args })
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    stdin: null,
    stdout: 'pipe',
    stderr: 'pipe',
    signal,
    killSignal: 'SIGTERM',
    ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
  })

  let timedOut = false
  const timeoutId = timeout > 0
    ? setTimeout(() => {
      timedOut = true
      proc.kill('SIGTERM')
    }, timeout)
    : null

  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      readStreamText(proc.stdout, onProgress && ((text) => onProgress({ type: 'output', stream: 'stdout', text }))),
      readStreamText(proc.stderr, onProgress && ((text) => onProgress({ type: 'output', stream: 'stderr', text }))),
    ])

    if (signal?.aborted || proc.signalCode === 'SIGTERM' && signal?.aborted) {
      throw createAbortError()
    }

    if (timedOut) {
      throw new GitCommandError(args, -1, stderr, stdout)
    }

    if (code !== 0 && !opts.okCodes?.includes(code)) {
      throw new GitCommandError(args, code, stderr, stdout)
    }

    return { stdout, stderr, code }
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId)
    }
  }
}

export async function runGitLines(
  args: string[],
  cwd: string,
  opts: GitRunOptions = {},
): Promise<string[]> {
  const { stdout } = await runGit(args, cwd, opts)
  return stdout.split('\n').filter((line) => line.length > 0)
}
