import { lstat, readdir, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { WorktreeCleanupCandidate, WorktreeSummary } from '@ingit/rpc-contract'
import { runGit } from './git-command.js'

function protectedReason(worktree: WorktreeSummary, worktrees: WorktreeSummary[]): string | null {
  if (worktree.path === worktrees[0]?.path) return 'Main worktree'
  if (worktree.isCurrent) return 'Current worktree'
  if (worktree.bare) return 'Bare repository'
  if (worktree.locked) return worktree.lockedReason ? `Locked · ${worktree.lockedReason}` : 'Locked'
  if (worktree.prunable) return 'Checkout missing'
  // Git also deletes ignored directories. One of them may be another checkout.
  if (worktrees.some((other) => {
    const child = relative(worktree.path, other.path)
    return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)
  })) return 'Contains another worktree'
  return null
}

async function registrationTime(path: string): Promise<number> {
  const [root, marker] = await Promise.all([lstat(path), lstat(join(path, '.git'))])
  if (!root.isDirectory() || !marker.isFile()) throw new Error('Checkout directory or Git link is missing')
  // Git creates this link with the checkout, independently of the tip commit's age.
  return marker.mtimeMs
}

export async function inspectWorktreeForCleanup(
  worktree: WorktreeSummary,
  worktrees: WorktreeSummary[],
  signal?: AbortSignal,
): Promise<WorktreeCleanupCandidate> {
  let blockedReason = protectedReason(worktree, worktrees)
  let registeredAt: number | null = null
  try {
    registeredAt = await registrationTime(worktree.path)
    if (!blockedReason) {
      const { stdout } = await runGit([
        '--no-optional-locks', 'status', '--porcelain=v1', '-z',
        '--untracked-files=normal', '--ignore-submodules=none',
      ], worktree.path, { signal })
      if (stdout) blockedReason = 'Uncommitted changes'
    }
  } catch {
    signal?.throwIfAborted()
    blockedReason ??= 'Could not inspect checkout'
  }
  return { ...worktree, registeredAt, blockedReason }
}

export async function getWorktreeCleanupCandidates(worktrees: WorktreeSummary[], signal?: AbortSignal) {
  const candidates: WorktreeCleanupCandidate[] = []
  // Git lists the primary checkout first. Only linked checkouts belong in cleanup.
  for (let start = 1; start < worktrees.length; start += 4) {
    signal?.throwIfAborted()
    candidates.push(...await Promise.all(worktrees.slice(start, start + 4).map(
      (worktree) => inspectWorktreeForCleanup(worktree, worktrees, signal),
    )))
  }
  return candidates
}

export async function estimateWorktreeCleanup(
  worktrees: WorktreeSummary[],
  paths: string[],
  commonGitDir: string,
  signal?: AbortSignal,
): Promise<number> {
  const directories: string[] = []
  const hardLinks = new Map<string, bigint>()
  let total = 0

  async function countEntry(path: string) {
    // lstat counts the link itself and never walks a symlink's target.
    const stat = await lstat(path, { bigint: true })
    if (stat.isDirectory()) {
      directories.push(path)
    } else if (stat.nlink > 1n) {
      // The blocks are freed only if this selection removes the last link.
      const key = `${stat.dev}:${stat.ino}`
      const seen = (hardLinks.get(key) ?? 0n) + 1n
      hardLinks.set(key, seen)
      if (seen < stat.nlink) return
    }
    total += Number(process.platform === 'win32' ? stat.size : stat.blocks * 512n)
  }

  for (const path of new Set(paths)) {
    signal?.throwIfAborted()
    const worktree = worktrees.find((entry) => entry.path === path)
    if (!worktree) throw new Error(`Worktree is no longer registered: ${path}`)
    const reason = protectedReason(worktree, worktrees)
    if (reason) throw new Error(`${path}: ${reason}`)
    await registrationTime(path)
    await countEntry(path)
    // Removal also releases this checkout's index, HEAD and reflog. The Git
    // link may be relative. Only count a private directory under worktrees/.
    const link = await readFile(join(path, '.git'), 'utf8')
    if (link.startsWith('gitdir: ')) {
      const gitDir = resolve(path, link.slice(8).replace(/\r?\n$/, ''))
      if (relative(join(commonGitDir, 'worktrees'), dirname(gitDir)) === '') await countEntry(gitDir)
    }
  }
  while (directories.length) {
    signal?.throwIfAborted()
    const dir = directories.pop()!
    const entries = await readdir(dir)
    for (let start = 0; start < entries.length; start += 32) {
      signal?.throwIfAborted()
      await Promise.all(entries.slice(start, start + 32).map((name) => countEntry(join(dir, name))))
    }
  }
  return total
}
