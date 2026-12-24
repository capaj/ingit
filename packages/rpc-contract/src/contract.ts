import { eventIterator, oc } from '@orpc/contract'
import { z } from 'zod'

// ---------------------------------------------------------------------------
// Shared schemas
// ---------------------------------------------------------------------------

export const CommitSha = z.string()
export const RepoId = z.string()

export const HeadInfo = z.object({
  kind: z.enum(['symbolic', 'detached']),
  refName: z.string().optional(),
  sha: CommitSha,
})

export const RefSummary = z.object({
  name: z.string(),
  shortName: z.string(),
  kind: z.enum(['head', 'remote', 'tag']),
  targetSha: CommitSha,
  peeledSha: CommitSha.optional(),
  upstream: z.string().optional(),
  ahead: z.number().optional(),
  behind: z.number().optional(),
  isCurrent: z.boolean().optional(),
  forcePushEligible: z.boolean().optional(),
})

export const RemoteSummary = z.object({
  name: z.string(),
  url: z.string(),
})

export const GithubForkSuggestion = z.object({
  remoteName: z.string(),
  fullName: z.string(),
  url: z.string(),
})

export const StashSummary = z.object({
  selector: z.string(),
  sha: CommitSha,
  parentSha: CommitSha,
  message: z.string(),
  createdAt: z.number(),
})

export const WorktreeSummary = z.object({
  path: z.string(),
  headSha: CommitSha.nullable(),
  branchRef: z.string().optional(),
  branchShortName: z.string().optional(),
  isCurrent: z.boolean(),
  detached: z.boolean(),
  bare: z.boolean(),
  locked: z.boolean(),
  lockedReason: z.string().optional(),
  prunable: z.boolean(),
  prunableReason: z.string().optional(),
})

const WorktreeCleanupCandidate = WorktreeSummary.extend({
  registeredAt: z.number().nullable(),
  dirty: z.boolean(),
  blockedReason: z.string().nullable(),
})

const ExpectedWorktree = WorktreeSummary.pick({ headSha: true, branchRef: true }).extend({
  registeredAt: z.number(),
})

export const WorktreeGraphState = z.object({
  path: z.string(),
  headSha: CommitSha,
  branch: z.string().optional(),
  changeCount: z.number(),
  conflictedCount: z.number(),
  mergeHeadShas: z.array(CommitSha).optional(),
  rebaseHeadSha: CommitSha.optional(),
})

export const CommitRow = z.object({
  row: z.number(),
  sha: CommitSha,
  parentShas: z.array(CommitSha),
  authorName: z.string(),
  authorEmail: z.string(),
  authorUnix: z.number(),
  committerUnix: z.number(),
  subject: z.string(),
  additions: z.number(),
  deletions: z.number(),
  locChanged: z.number(),
  bodyPreview: z.string().optional(),
  refNames: z.array(z.string()),
  lane: z.number(),
})

export const EdgeSegment = z.object({
  fromRow: z.number(),
  toRow: z.number(),
  fromLane: z.number(),
  toLane: z.number(),
  kind: z.enum(['linear', 'merge', 'fork']),
})

export const ChangedPath = z.object({
  path: z.string(),
  oldPath: z.string().optional(),
  status: z.enum(['A', 'M', 'D', 'R', 'C', 'T', 'U']),
})

export const WorktreeFileStatus = z.enum(['A', 'M', 'D', 'R', 'C', 'T', 'U', '?'])

export const WorktreeFile = z.object({
  path: z.string(),
  oldPath: z.string().optional(),
  status: WorktreeFileStatus,
})

export const WorktreeChanges = z.object({
  branch: z.string().optional(),
  headSha: CommitSha,
  mergeHeadShas: z.array(CommitSha).optional(),
  rebaseHeadSha: CommitSha.optional(),
  staged: z.array(WorktreeFile),
  unstaged: z.array(WorktreeFile),
})

export const PackageManagerInstallEvent = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('start'),
    command: z.string(),
  }),
  z.object({
    type: z.literal('output'),
    stream: z.enum(['stdout', 'stderr', 'status']),
    text: z.string(),
  }),
  z.object({
    type: z.literal('complete'),
    ok: z.boolean(),
    exitCode: z.number().optional(),
    error: z.string().optional(),
    changes: WorktreeChanges.optional(),
  }),
])

const GitCommandEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('command'), args: z.array(z.string()) }),
  z.object({ type: z.literal('output'), stream: z.enum(['stdout', 'stderr']), text: z.string() }),
])
export type GitCommandEvent = z.infer<typeof GitCommandEvent>

const CheckoutEvent = z.union([
  GitCommandEvent,
  z.object({ type: z.literal('complete'), error: z.string().optional() }),
])
export type CheckoutEvent = z.infer<typeof CheckoutEvent>

const GitActionFailure = z.object({
  type: z.literal('failure'),
  message: z.string(),
  code: z.string().optional(),
  data: z.unknown().optional(),
})
export type GitActionFailure = z.infer<typeof GitActionFailure>

function gitAction<Input extends z.ZodType, Result extends z.ZodType>(input: Input, result: Result) {
  const procedure = oc.input(input)
  return {
    plain: procedure.output(result),
    streamed: procedure.output(eventIterator(z.union([
      GitCommandEvent,
      GitActionFailure,
      z.object({ type: z.literal('complete'), result }),
    ]))),
  }
}

export const StageActionKind = z.enum([
  'stage',
  'unstage',
  'stage-all',
  'unstage-all',
  'discard',
  'discard-all',
])

export const WorktreeDiffArea = z.enum(['staged', 'unstaged'])

export const ImagePreview = z.object({
  dataUrl: z.string(),
  byteSize: z.number(),
})

export const ImageDiff = z.object({
  before: ImagePreview.nullable(),
  after: ImagePreview.nullable(),
})

export const CommitActionKind = z.enum(['cherry-pick', 'revert', 'uncommit', 'squash'])
export const MergePreviewReason = z.enum(['current-branch', 'detached-head', 'up-to-date', 'missing-ref'])
export const InProgressOperationKind = z.enum(['merge', 'rebase'])
export const RefActionKind = z.enum(['checkout', 'push', 'fetch', 'delete', 'delete-tag', 'move', 'reset', 'create', 'create-tag'])

export const ReflogEntryKind = z.enum([
  'commit', 'amend', 'checkout', 'reset', 'rebase', 'squash', 'merge',
  'cherry-pick', 'revert', 'pull', 'branch', 'clone', 'other',
])

export const ReflogEntry = z.object({
  index: z.number(),
  selector: z.string(),
  sha: CommitSha,
  oldSha: CommitSha.nullable(),
  kind: ReflogEntryKind,
  message: z.string(),
  subject: z.string(),
  authorName: z.string(),
  authorEmail: z.string(),
  committerUnix: z.number(),
  entryUnix: z.number(),
  isReachable: z.boolean(),
  refNames: z.array(z.string()),
})

export const DirectoryEntry = z.object({
  name: z.string(),
  path: z.string(),
  isGitRepo: z.boolean(),
})

export const AgentSessionKind = z.enum(['terminal', 'ide', 'background'])
export const AgentName = z.enum(['claude', 'codex'])
const AppSettings = z.object({ autoUpdate: z.boolean(), commitMessageAgent: AgentName.nullable() })

export const AgentSession = z.object({
  pid: z.number(),
  /** Which coding agent this session runs. */
  agent: AgentName,
  kind: AgentSessionKind,
  /** Working directory of the claude process (usually the repo it works in). */
  cwd: z.string(),
  /** Root of the git repository containing cwd, or null when outside any repo. */
  gitRoot: z.string().nullable(),
  /** Controlling terminal (e.g. /dev/pts/12) for terminal sessions. */
  tty: z.string().nullable(),
  /** IDE hosting the session ('vscode', 'cursor', ...) for ide sessions. */
  ide: z.string().nullable(),
  /** Whether focusAgentSession can bring this session's window to front. */
  focusable: z.boolean(),
  /**
   * True when the session looks actively working (inference streaming / tool
   * running), false when idle, null before enough CPU samples exist.
   */
  busy: z.boolean().nullable(),
  /** Conversation title (what the agent shows in its terminal tab), if known. */
  title: z.string().nullable(),
})

export const FocusCapabilities = z.object({
  /** 'x11' | 'wayland' | 'unknown' */
  displayServer: z.string(),
  /** True when a terminal-window activation backend is available. */
  canFocusTerminals: z.boolean(),
  /**
   * True when terminal focus is unavailable but installing the GNOME window
   * activation extension (via the legacy-named installWindowCalls RPC) would enable it.
   */
  canInstallWindowCalls: z.boolean(),
})

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

const RefTarget = z.object({ repoId: RepoId, refName: z.string() })
const HistoryActionResult = z.object({ ok: z.boolean(), message: z.string(), headSha: CommitSha })
const gitActions = {
  refAction: gitAction(
    z.object({
      repoId: RepoId,
      action: RefActionKind,
      refName: z.string(),
      sha: CommitSha,
      // For `push`: force-push (--force-with-lease). Needed after a rebase, when
      // the branch diverged from its upstream and a normal push is rejected.
      force: z.boolean().optional(),
      // For `push` and `fetch`: the remote selected in the client.
      remote: z.string().optional(),
    }),
    z.object({
      ok: z.boolean(),
      message: z.string(),
    }),
  ),
  commitAction: gitAction(
    z.object({
      repoId: RepoId,
      sha: CommitSha,
      action: CommitActionKind,
      message: z.string().optional(),
    }),
    HistoryActionResult,
  ),
  mergeRef: gitAction(RefTarget, HistoryActionResult),
  rebaseRef: gitAction(RefTarget, HistoryActionResult),
}

export const contract = {
  graphAction: {
    refAction: gitActions.refAction.streamed,
    commitAction: gitActions.commitAction.streamed,
    mergeRef: gitActions.mergeRef.streamed,
    rebaseRef: gitActions.rebaseRef.streamed,
  },

  getAppSettings: oc.input(z.object({})).output(AppSettings),
  setAutoUpdate: oc.input(z.object({ autoUpdate: z.boolean() })).output(AppSettings),
  setCommitMessageAgent: oc.input(z.object({ commitMessageAgent: AgentName })).output(AppSettings),
  getInstalledCommitMessageAgents: oc.input(z.object({})).output(z.array(AgentName)),

  openRepo: oc
    .input(z.object({ path: z.string() }))
    .output(z.object({
      repoId: RepoId,
      rootPath: z.string(),
      currentWorktreePath: z.string(),
      githubUrl: z.string().nullable(),
      head: HeadInfo,
    })),

  openTerminal: oc
    .input(z.object({ repoId: RepoId }))
    .output(z.object({
      ok: z.boolean(),
      error: z.string().optional(),
    })),

  getRecentRepos: oc
    .input(z.object({}))
    .output(z.array(z.string())),

  discoverRepos: oc
    .input(z.object({ folder: z.string().optional() }))
    .output(z.object({
      folder: z.string(),
      repos: z.array(z.string()),
    })),

  listDirectory: oc
    .input(z.object({ folder: z.string().optional() }))
    .output(z.object({
      path: z.string(),
      parentPath: z.string().nullable(),
      isGitRepo: z.boolean(),
      entries: z.array(DirectoryEntry),
      error: z.string().optional(),
    })),

  getRefs: oc
    .input(z.object({ repoId: RepoId }))
    .output(z.array(RefSummary)),

  getRepositoryVersion: oc
    .input(z.object({ repoId: RepoId, hideAgentCheckpoints: z.boolean().optional() }))
    .output(z.string()),

  getRemotes: oc
    .input(z.object({ repoId: RepoId }))
    .output(z.array(RemoteSummary)),

  getDefaultRemote: oc
    .input(z.object({ repoId: RepoId }))
    .output(z.string().nullable()),

  setDefaultRemote: oc
    .input(z.object({
      repoId: RepoId,
      name: z.string().trim().min(1).max(255),
    }))
    .output(z.object({
      ok: z.boolean(),
      name: z.string(),
    })),

  getGithubForkSuggestion: oc
    .input(z.object({ repoId: RepoId }))
    .output(GithubForkSuggestion.nullable()),

  addRemote: oc
    .input(z.object({
      repoId: RepoId,
      name: z.string().trim().min(1).max(255),
      url: z.string().trim().min(1).max(4_096),
    }))
    .output(z.object({
      ok: z.boolean(),
      remotes: z.array(RemoteSummary),
    })),

  setRemoteUrl: oc
    .input(z.object({
      repoId: RepoId,
      name: z.string().min(1).max(255),
      expectedUrl: z.string(),
      url: z.string().trim().min(1).max(4_096),
    }))
    .output(z.object({
      ok: z.boolean(),
      remotes: z.array(RemoteSummary),
    })),

  removeRemote: oc
    .input(z.object({
      repoId: RepoId,
      name: z.string().min(1).max(255),
    }))
    .output(z.object({
      ok: z.boolean(),
      remotes: z.array(RemoteSummary),
    })),

  getWorktrees: oc
    .input(z.object({ repoId: RepoId }))
    .output(z.array(WorktreeSummary)),

  getWorktreeCleanupCandidates: oc
    .input(z.object({ repoId: RepoId }))
    .output(z.array(WorktreeCleanupCandidate)),

  estimateWorktreeCleanup: oc
    .input(z.object({ repoId: RepoId, paths: z.array(z.string()).min(1) }))
    .output(z.number().nonnegative()),

  removeWorktree: oc
    .input(z.object({
      repoId: RepoId,
      path: z.string(),
      moveCurrentBranchToMain: z.boolean().optional(),
      expectedWorktree: ExpectedWorktree.optional(),
      allowUncommittedChanges: z.boolean().optional(),
      moveToTrash: z.boolean().optional(),
    }))
    .output(z.object({
      ok: z.boolean(),
      worktrees: z.array(WorktreeSummary),
      nextWorktreePath: z.string().optional(),
    })),

  getStatus: oc
    .input(z.object({ repoId: RepoId }))
    .output(z.object({
      branch: z.string().optional(),
      headSha: CommitSha,
      stagedCount: z.number(),
      unstagedCount: z.number(),
      untrackedCount: z.number(),
      conflictedCount: z.number(),
    })),

  getWorktreeChanges: oc
    .input(z.object({ repoId: RepoId }))
    .output(WorktreeChanges),

  getWorktreeGraphStates: oc
    .input(z.object({ repoId: RepoId }))
    .output(z.array(WorktreeGraphState)),

  getStashes: oc
    .input(z.object({ repoId: RepoId }))
    .output(z.array(StashSummary)),

  getStashDiff: oc
    .input(z.object({ repoId: RepoId, stashSha: CommitSha }))
    .output(z.object({
      sha: CommitSha,
      changedPaths: z.array(ChangedPath),
      additions: z.number(),
      deletions: z.number(),
    })),

  getStashFileDiff: oc
    .input(z.object({
      repoId: RepoId,
      stashSha: CommitSha,
      path: z.string(),
      oldPath: z.string().optional(),
    }))
    .output(z.object({
      sha: CommitSha,
      path: z.string(),
      patchText: z.string(),
      isBinary: z.boolean(),
      imageDiff: ImageDiff.optional(),
    })),

  stashAction: oc
    .input(z.discriminatedUnion('action', [
      z.object({
        repoId: RepoId,
        action: z.literal('create'),
        message: z.string().optional(),
      }),
      z.object({
        repoId: RepoId,
        action: z.literal('apply'),
        stashSha: CommitSha,
      }),
      z.object({
        repoId: RepoId,
        action: z.literal('drop'),
        stashSha: CommitSha,
      }),
    ]))
    .output(z.object({
      ok: z.boolean(),
      message: z.string(),
      stashes: z.array(StashSummary),
      changes: WorktreeChanges,
    })),

  stageAction: oc
    .input(z.object({
      repoId: RepoId,
      action: StageActionKind,
      paths: z.array(z.string()),
    }))
    .output(WorktreeChanges),

  installAndResolveLockfile: oc
    .input(z.object({
      repoId: RepoId,
      path: z.string(),
      fileName: z.string().min(1).max(255),
      command: z.string().min(1).max(1_000),
    }))
    .output(eventIterator(PackageManagerInstallEvent)),

  getWorktreeFileDiff: oc
    .input(z.object({
      repoId: RepoId,
      path: z.string(),
      area: WorktreeDiffArea,
      // Original path for staged renames/copies, so the patch shows the rename.
      oldPath: z.string().optional(),
    }))
    .output(z.object({
      path: z.string(),
      area: WorktreeDiffArea,
      patchText: z.string(),
      isBinary: z.boolean(),
      imageDiff: ImageDiff.optional(),
    })),

  generateCommitMessage: oc
    .input(z.object({ repoId: RepoId }))
    .output(z.object({ message: z.string().min(1), agent: AgentName })),

  commit: oc
    .input(z.object({
      repoId: RepoId,
      message: z.string().min(1),
      // Pass --no-verify to skip pre-commit / commit-msg hooks.
      noVerify: z.boolean().optional(),
      // Replace the previous commit (git commit --amend) instead of adding one.
      amend: z.boolean().optional(),
    }))
    .output(z.object({
      ok: z.boolean(),
      headSha: CommitSha,
      changes: WorktreeChanges,
    })),

  queryHistory: oc
    .input(z.object({
      repoId: RepoId,
      scope: z.object({
        kind: z.enum(['all', 'ref', 'range', 'path']),
        value: z.string().optional(),
        secondaryValue: z.string().optional(),
      }),
      anchor: z.object({
        kind: z.enum(['head', 'ref', 'sha', 'row', 'mergeBase']),
        value: z.string().optional(),
        secondaryValue: z.string().optional(),
      }),
      beforeRows: z.number(),
      afterRows: z.number(),
      firstParent: z.boolean(),
      topoOrder: z.boolean(),
      normalizeAcrossWorktrees: z.boolean().optional(),
      hideAgentCheckpoints: z.boolean().optional(),
    }))
    .output(z.object({
      projectionId: z.string(),
      rows: z.array(CommitRow),
      edges: z.array(EdgeSegment),
      checkpointsKnownUntilRow: z.number(),
      totalRowsKnown: z.number().optional(),
      hasMoreBefore: z.boolean(),
      hasMoreAfter: z.boolean(),
      indexingState: z.enum(['cold', 'warming', 'warm']),
    })),

  getCommitDetail: oc
    .input(z.object({ repoId: RepoId, sha: CommitSha }))
    .output(z.object({
      sha: CommitSha,
      parents: z.array(CommitSha),
      authorName: z.string(),
      authorEmail: z.string(),
      authorUnix: z.number(),
      committerName: z.string(),
      committerEmail: z.string(),
      committerUnix: z.number(),
      subject: z.string(),
      body: z.string(),
      treeSha: z.string(),
      refs: z.array(z.string()),
      isPushed: z.boolean(),
    })),

  getCommitAuthor: oc
    .input(z.object({ repoId: RepoId, sha: CommitSha }))
    .output(z.object({
      avatarUrl: z.string().nullable(),
    })),

  getCommitDiff: oc
    .input(z.object({ repoId: RepoId, sha: CommitSha }))
    .output(z.object({
      sha: CommitSha,
      changedPaths: z.array(ChangedPath),
      additions: z.number(),
      deletions: z.number(),
      patchText: z.string().optional(),
    })),

  getCommitFileDiff: oc
    .input(z.object({
      repoId: RepoId,
      sha: CommitSha,
      path: z.string(),
      oldPath: z.string().optional(),
    }))
    .output(z.object({
      sha: CommitSha,
      path: z.string(),
      patchText: z.string(),
      isBinary: z.boolean(),
      imageDiff: ImageDiff.optional(),
    })),

  getCommitPRs: oc
    .input(z.object({ repoId: RepoId, sha: CommitSha }))
    .output(z.array(z.object({
      number: z.number(),
      title: z.string(),
      url: z.string(),
      state: z.string(),
      mergedAt: z.string().nullable(),
    }))),

  getCommitCIStatus: oc
    .input(z.object({ repoId: RepoId, sha: CommitSha }))
    .output(z.object({
      state: z.enum(['success', 'pending', 'failure', 'error', 'neutral', 'none']),
      runs: z.array(z.object({
        name: z.string(),
        description: z.string().optional(),
        state: z.enum(['success', 'pending', 'failure', 'error', 'neutral']),
        url: z.string().optional(),
      })),
    })),

  getCommitCIStatuses: oc
    .input(z.object({ repoId: RepoId, shas: z.array(CommitSha) }))
    .output(z.record(z.string(), z.object({
      state: z.enum(['success', 'pending', 'failure', 'error', 'neutral', 'none']),
      runs: z.array(z.object({
        name: z.string(),
        description: z.string().optional(),
        state: z.enum(['success', 'pending', 'failure', 'error', 'neutral']),
        url: z.string().optional(),
      })),
    }))),

  commitAction: gitActions.commitAction.plain,

  getMergePreview: oc
    .input(z.object({
      repoId: RepoId,
      refName: z.string(),
    }))
    .output(z.object({
      mergeable: z.boolean(),
      reason: MergePreviewReason.optional(),
      sourceRefName: z.string(),
      sourceSha: CommitSha.optional(),
      targetRefName: z.string().optional(),
      targetSha: CommitSha.optional(),
      requiresFetch: z.boolean(),
    })),

  mergeRef: gitActions.mergeRef.plain,

  rebaseRef: gitActions.rebaseRef.plain,

  abortOperation: oc
    .input(z.object({
      repoId: RepoId,
      operation: InProgressOperationKind,
    }))
    .output(z.object({
      ok: z.boolean(),
      message: z.string(),
      headSha: CommitSha,
      changes: WorktreeChanges,
    })),

  continueOperation: oc
    .input(z.object({
      repoId: RepoId,
      operation: InProgressOperationKind,
    }))
    .output(z.object({
      ok: z.boolean(),
      message: z.string(),
      headSha: CommitSha,
      changes: WorktreeChanges,
    })),

  checkout: oc
    .input(z.object({ repoId: RepoId, ref: z.string() }))
    .output(eventIterator(CheckoutEvent)),

  refAction: gitActions.refAction.plain,

  getReflog: oc
    .input(z.object({
      repoId: RepoId,
      ref: z.string().optional(),
      maxCount: z.number().optional(),
    }))
    .output(z.object({
      refName: z.string(),
      entries: z.array(ReflogEntry),
    })),

  listAgentSessions: oc
    .input(z.object({}))
    .output(z.object({
      sessions: z.array(AgentSession),
      capabilities: FocusCapabilities,
    })),

  focusAgentSession: oc
    .input(z.object({
      pid: z.number(),
      /**
       * The session's workspace cwd. Needed when the process's own cwd isn't
       * the workspace (codex app-server hosts several conversations from $HOME).
       */
      cwd: z.string().optional(),
    }))
    .output(z.object({
      ok: z.boolean(),
      /** How the focus was performed ('ide-cli', 'activate-by-title', 'window-calls', 'wmctrl'). */
      method: z.string().optional(),
      error: z.string().optional(),
    })),

  /**
   * Prompt the user (via GNOME's native consent dialog) to install the
   * "Activate Window By Title" shell extension that terminal-window focusing
   * needs on GNOME Wayland. The RPC name is retained for compatibility.
   */
  installWindowCalls: oc
    .input(z.object({}))
    .output(z.object({
      ok: z.boolean(),
      error: z.string().optional(),
    })),
}
