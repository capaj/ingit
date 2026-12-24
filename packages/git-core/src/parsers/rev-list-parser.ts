import { availableParallelism } from 'node:os'
import { createAbortError, readStreamLines, readStreamText, requireReadableStream } from '../bun-process.js'

export interface RevListEntry {
  sha: string
  parentShas: string[]
}

export interface RevListEntryWithMeta extends RevListEntry {
  authorName: string
  authorEmail: string
  authorUnix: number
  committerUnix: number
  subject: string
  additions: number
  deletions: number
  locChanged: number
}

export function parseRevListLine(line: string): RevListEntry | null {
  const trimmed = line.trim()
  if (!trimmed) return null

  const parts = trimmed.split(' ')
  if (parts.length === 0 || !parts[0]) return null

  const sha = parts[0]
  const parentShas = parts.slice(1).filter((s) => s.length > 0)

  return { sha, parentShas }
}

/**
 * Stream rev-list with --parents only (topology).
 */
export function streamRevList(
  args: string[],
  cwd: string,
  onCommit: (entry: RevListEntry) => void,
  signal?: AbortSignal,
): Promise<number> {
  return streamRevListInternal(args, cwd, onCommit, signal)
}

/**
 * Stream history entries with topology, commit metadata, and total changed lines.
 * This uses `git log --numstat` because `git rev-list` does not support numstat.
 *
 * Output per commit is:
 *   commit <sha> [<parent>...]
 *   <authorName>\0<authorEmail>\0<authorUnix>\0<committerUnix>\0<subject>
 *   <added>\t<deleted>\t<path>
 *   ...
 *
 * Counting changed lines means diffing every commit, which dominates the cost.
 * Pass `lineStats: false` to leave the counts at zero.
 */
export function streamRevListWithMeta(
  args: string[],
  cwd: string,
  onCommit: (entry: RevListEntryWithMeta) => void,
  signal?: AbortSignal,
  options: { lineStats?: boolean } = {},
): Promise<number> {
  return streamRevListWithMetaInternal(
    options.lineStats === false ? args : ['--numstat', ...args], cwd, onCommit, signal,
  )
}

const LINE_STATS_BATCH_SIZE = 25
// Leave cores free: this runs while the rest of the repository is loading.
const LINE_STATS_MAX_PROCESSES = Math.max(1, Math.min(4, availableParallelism() - 1))

/** Count changed lines for individual commits, sharing the diffs between a few Git processes. */
export async function streamCommitLineStats(
  shas: string[],
  cwd: string,
  onCommit: (entry: RevListEntryWithMeta) => void,
  signal?: AbortSignal,
): Promise<void> {
  const processes = Math.min(LINE_STATS_MAX_PROCESSES, Math.ceil(shas.length / LINE_STATS_BATCH_SIZE))
  // Deal commits out in turn, because large ones tend to sit next to each other.
  await Promise.all(Array.from({ length: processes }, (_, index) => streamRevListWithMetaInternal(
    ['--numstat', '--no-walk=unsorted', '--stdin'],
    cwd,
    onCommit,
    signal,
    shas.filter((_sha, position) => position % processes === index).join('\n') + '\n',
  )))
}

async function streamRevListInternal(
  args: string[],
  cwd: string,
  onCommit: (entry: RevListEntry) => void,
  signal?: AbortSignal,
): Promise<number> {
  if (signal?.aborted) {
    throw createAbortError()
  }

  const proc = spawnRevListProcess(['rev-list', ...args], cwd, signal)
  const stdout = requireReadableStream(proc.stdout, 'git rev-list stdout')
  const stderrPromise = readStreamText(proc.stderr)
  let count = 0

  await readStreamLines(stdout, (line) => {
    const entry = parseRevListLine(line)
    if (!entry) {
      return
    }

    count++
    onCommit(entry)
  })

  await assertRevListExit(proc, stderrPromise, signal)
  return count
}

async function streamRevListWithMetaInternal(
  args: string[],
  cwd: string,
  onCommit: (entry: RevListEntryWithMeta) => void,
  signal?: AbortSignal,
  stdin?: string,
): Promise<number> {
  if (signal?.aborted) {
    throw createAbortError()
  }

  const proc = spawnHistoryLogProcess(
    ['log', '--format=commit %H %P%n%aN%x00%aE%x00%at%x00%ct%x00%s', ...args],
    cwd,
    signal,
    stdin,
  )
  const stdout = requireReadableStream(proc.stdout, 'git rev-list stdout')
  const stderrPromise = readStreamText(proc.stderr)
  let count = 0
  let pendingEntry: RevListEntryWithMeta | null = null
  let awaitingMetaLine = false

  const flushPending = () => {
    if (!pendingEntry || awaitingMetaLine) {
      return
    }

    count++
    onCommit(pendingEntry)
    pendingEntry = null
  }

  await readStreamLines(stdout, (line) => {
    if (line.startsWith('commit ')) {
      const rest = line.slice(7)
      const parts = rest.split(' ').filter((part) => part.length > 0)
      flushPending()
      pendingEntry = {
        sha: parts[0] ?? '',
        parentShas: parts.slice(1).filter((s) => s.length > 0),
        authorName: '',
        authorEmail: '',
        authorUnix: 0,
        committerUnix: 0,
        subject: '',
        additions: 0,
        deletions: 0,
        locChanged: 0,
      }
      awaitingMetaLine = true
      return
    }

    if (!pendingEntry) {
      return
    }

    if (awaitingMetaLine) {
      if (!line) {
        return
      }

      const parts = line.split('\0')
      pendingEntry.authorName = parts[0] ?? ''
      pendingEntry.authorEmail = parts[1] ?? ''
      pendingEntry.authorUnix = parseInt(parts[2] ?? '0', 10)
      pendingEntry.committerUnix = parseInt(parts[3] ?? '0', 10)
      pendingEntry.subject = parts[4] ?? ''
      awaitingMetaLine = false
      return
    }

    if (!line) {
      return
    }

    const parts = line.split('\t')
    if (parts.length < 3) {
      return
    }

    const additions = parseNumstatValue(parts[0])
    const deletions = parseNumstatValue(parts[1])
    pendingEntry.additions += additions
    pendingEntry.deletions += deletions
    pendingEntry.locChanged += additions + deletions
  })

  flushPending()
  await assertRevListExit(proc, stderrPromise, signal)
  return count
}

function spawnRevListProcess(args: string[], cwd: string, signal?: AbortSignal): Bun.Subprocess {
  return Bun.spawn(['git', ...args], {
    cwd,
    stdin: null,
    stdout: 'pipe',
    stderr: 'pipe',
    signal,
    killSignal: 'SIGTERM',
  })
}

function spawnHistoryLogProcess(
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  stdin?: string,
): Bun.Subprocess {
  return Bun.spawn(['git', ...args], {
    cwd,
    stdin: stdin === undefined ? null : new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
    signal,
    killSignal: 'SIGTERM',
  })
}

function parseNumstatValue(value: string): number {
  if (value === '-' || value.length === 0) {
    return 0
  }

  const parsed = parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : 0
}

async function assertRevListExit(
  proc: Bun.Subprocess,
  stderrPromise: Promise<string>,
  signal?: AbortSignal,
): Promise<void> {
  const [code, stderrOutput] = await Promise.all([proc.exited, stderrPromise])

  if (signal?.aborted || proc.signalCode) {
    throw createAbortError()
  }

  if (code !== 0) {
    throw new Error(`git rev-list exited with code ${code}: ${stderrOutput.trim()}`)
  }
}
