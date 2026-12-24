import { randomBytes } from 'node:crypto'
import { Projection } from '@ingit/graph-core'
import { runGit } from '@ingit/git-core'
import { AGENT_CHECKPOINT_NAMESPACES } from './agent-checkpoints.js'
import type { RepoSession, RevListEntryWithMeta } from '@ingit/git-core'
import type {
  HistoryQuery,
  HistoryWindowResponse,
  CommitRow,
  RefSummary,
} from '@ingit/rpc-contract'

/** Resolve HEAD dynamically — session.head may be stale after checkout. */
async function resolveHeadSha(session: RepoSession): Promise<string> {
  try {
    const { stdout } = await runGit(['rev-parse', 'HEAD'], session.rootPath)
    return stdout.trim()
  } catch {
    return session.head.sha
  }
}

async function resolveAnchorSha(
  session: RepoSession,
  query: HistoryQuery,
): Promise<string | null> {
  const { anchor } = query
  switch (anchor.kind) {
    case 'head':
      return resolveHeadSha(session)
    case 'ref': {
      if (!anchor.value) return session.head.sha
      try {
        const { stdout } = await runGit(['rev-parse', anchor.value], session.rootPath)
        return stdout.trim()
      } catch {
        return null
      }
    }
    case 'sha':
      return anchor.value ?? null
    case 'row':
      return session.head.sha
    case 'mergeBase': {
      if (!anchor.value || !anchor.secondaryValue) return session.head.sha
      try {
        const { stdout } = await runGit(
          ['merge-base', anchor.value, anchor.secondaryValue],
          session.rootPath,
        )
        return stdout.trim()
      } catch {
        return session.head.sha
      }
    }
    default:
      return session.head.sha
  }
}

function buildRevListArgs(
  query: HistoryQuery,
  anchorSha: string | null,
  worktreeHeadShas: string[] = [],
): string[] {
  const args: string[] = []

  if (query.firstParent) args.push('--first-parent')
  // Vertical graph position is derived from rev-list order, so commits must
  // remain monotonic in time. `--date-order` keeps newer side-branch commits
  // above older mainline commits while still ensuring children appear before
  // their parents.
  args.push('--date-order')

  const { scope, anchor } = query

  // If anchor is a specific SHA, start from that SHA (not --all)
  // so we get commits around that point in history
  if (anchor.kind === 'sha' && anchor.value) {
    args.push(anchor.value)
  } else {
    switch (scope.kind) {
      case 'all':
        args.push(
          '--exclude=refs/stash',
          // Anything a branch, tag or worktree also reaches is still listed.
          ...(query.hideAgentCheckpoints !== false
            ? AGENT_CHECKPOINT_NAMESPACES.map((namespace) => `--exclude=refs/${namespace}/*`)
            : []),
          '--all',
          ...(worktreeHeadShas.length > 0 ? worktreeHeadShas : ['HEAD']),
        )
        break
      case 'ref':
        args.push(scope.value ?? (anchorSha ?? 'HEAD'))
        break
      case 'range':
        if (scope.value && scope.secondaryValue) {
          args.push(`${scope.value}..${scope.secondaryValue}`)
        } else {
          args.push(scope.value ?? (anchorSha ?? 'HEAD'))
        }
        break
      case 'path':
        args.push(anchorSha ?? 'HEAD', '--', scope.value ?? '')
        break
      default:
        args.push(anchorSha ?? 'HEAD')
    }
  }

  args.push('--parents')

  const total = query.beforeRows + query.afterRows
  args.push(`--max-count=${total}`)

  return args
}

/**
 * Resolve the tip of the lane-0 "center line".
 *
 * Normally this is HEAD. But when the current branch's upstream remote ref is
 * ahead of HEAD on a pure first-parent line (the common state right after a
 * `fetch`), the fetched commits are first-parent *descendants* of HEAD. The
 * lane allocator reserves lane 0 by walking first-parents *down* from the tip,
 * so it would never reach those descendants and they'd fork into a side lane.
 * Returning the upstream tip pulls them onto HEAD's vertical lane instead.
 */
function resolveCenterLineSha(
  headSha: string | undefined,
  rawEntries: RevListEntryWithMeta[],
  refs: RefSummary[],
  branchName?: string,
): string | undefined {
  if (!headSha) return headSha
  const current = branchName
    ? refs.find((ref) => ref.kind === 'head' && ref.shortName === branchName)
    : refs.find((ref) => ref.kind === 'head' && ref.isCurrent)
  if (!current?.upstream) return headSha

  const upstreamRef = refs.find(
    (ref) => ref.kind === 'remote' && ref.name === current.upstream,
  )
  if (!upstreamRef) return headSha

  const upstreamSha = upstreamRef.peeledSha ?? upstreamRef.targetSha
  if (upstreamSha === headSha) return headSha

  // Walk first-parents down from the upstream tip; only adopt it as the center
  // tip if HEAD lies on that chain (otherwise the branches have diverged and
  // the remote commits are a genuine side branch).
  const firstParent = new Map<string, string | undefined>()
  for (const entry of rawEntries) firstParent.set(entry.sha, entry.parentShas[0])

  const seen = new Set<string>()
  let cursor: string | undefined = upstreamSha
  while (cursor !== undefined && !seen.has(cursor)) {
    if (cursor === headSha) return upstreamSha
    seen.add(cursor)
    cursor = firstParent.get(cursor)
  }

  return headSha
}

export async function handleHistoryQuery(
  session: RepoSession,
  query: HistoryQuery,
): Promise<HistoryWindowResponse> {
  const total = query.beforeRows + query.afterRows
  const normalizeAcrossWorktrees = query.normalizeAcrossWorktrees !== false
    && query.scope.kind === 'all'
  const [anchorSha, worktrees] = await Promise.all([
    resolveAnchorSha(session, query),
    normalizeAcrossWorktrees ? session.getWorktrees().catch(() => []) : Promise.resolve([]),
  ])
  const worktreeHeadShas = [...new Set(
    worktrees
      .filter((worktree) => !worktree.bare && !worktree.prunable && worktree.headSha)
      .map((worktree) => worktree.headSha!),
  )].sort()
  const revArgs = buildRevListArgs(query, anchorSha, worktreeHeadShas)

  const projectionId = randomBytes(8).toString('hex')
  const projection = new Projection(
    projectionId,
    session.repoId,
    query.scope,
    'date',
  )

  const readEntries = async (): Promise<RevListEntryWithMeta[]> => {
    if (query.scope.kind !== 'path' && !query.firstParent) return session.readHistory(revArgs)
    const entries: RevListEntryWithMeta[] = []
    await session.streamTopologyWithMeta(revArgs, (entry) => entries.push(entry))
    return entries
  }

  const [rawEntries, headSha, refs] = await Promise.all([
    readEntries().catch((err: unknown) => {
      console.error('rev-list streaming error:', err)
      return []
    }),
    query.anchor.kind === 'head' && anchorSha ? anchorSha : resolveHeadSha(session),
    // Refs are needed both to label commits and to detect when the current
    // branch's upstream is ahead of HEAD (so the fetched commits share its lane).
    session.getRefs(),
  ])

  if (rawEntries.length === 0) {
    return {
      projectionId,
      rows: [],
      edges: [],
      checkpointsKnownUntilRow: 0,
      hasMoreBefore: false,
      hasMoreAfter: false,
      indexingState: 'cold',
    }
  }

  projection.appendEntries(rawEntries)

  // `git worktree list` always reports the main worktree first. Use that
  // stable checkout as the normalized center line so opening a linked or
  // detached worktree cannot mirror or reshuffle the graph.
  const primaryWorktree = normalizeAcrossWorktrees
    ? worktrees.find((worktree) => !worktree.bare && !worktree.prunable && worktree.headSha)
    : undefined
  const centerLineSha = resolveCenterLineSha(
    primaryWorktree?.headSha ?? headSha,
    rawEntries,
    refs,
    primaryWorktree?.branchShortName,
  )

  const { lanes, edges } = projection.computeGeometry(0, rawEntries.length - 1, undefined, centerLineSha)

  // Build sha → ref names map from refs
  const shaToRefs = new Map<string, string[]>()
  for (const ref of refs) {
    const sha = ref.peeledSha ?? ref.targetSha
    const existing = shaToRefs.get(sha)
    if (existing) {
      existing.push(ref.shortName)
    } else {
      shaToRefs.set(sha, [ref.shortName])
    }
  }

  const rows: CommitRow[] = rawEntries.map((entry, i) => ({
    row: i,
    sha: entry.sha,
    parentShas: entry.parentShas,
    authorName: entry.authorName,
    authorEmail: entry.authorEmail,
    authorUnix: entry.authorUnix,
    committerUnix: entry.committerUnix,
    subject: entry.subject,
    additions: entry.additions,
    deletions: entry.deletions,
    locChanged: entry.locChanged,
    refNames: shaToRefs.get(entry.sha) ?? [],
    lane: lanes.get(entry.sha) ?? 0,
  }))

  return {
    projectionId,
    rows,
    edges,
    checkpointsKnownUntilRow: rows.length - 1,
    totalRowsKnown: rows.length,
    hasMoreBefore: false,
    hasMoreAfter: rawEntries.length >= total,
    indexingState: 'warm',
  }
}
