import type { WorktreeSummary } from '@ingit/rpc-contract'

export function worktreeDisplayName(worktree: WorktreeSummary): string {
  if (worktree.branchShortName) return worktree.branchShortName
  if (worktree.detached && worktree.headSha) return `Detached at ${worktree.headSha.slice(0, 8)}`
  const normalized = worktree.path.replace(/[\\/]+$/, '')
  return normalized.split(/[\\/]+/).at(-1) || worktree.path
}
