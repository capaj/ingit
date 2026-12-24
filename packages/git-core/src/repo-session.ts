import { randomBytes } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type {
  RefSummary,
  WorktreeStatusResponse,
  WorktreeChangesResponse,
  CommitDetailResponse,
  ReflogResponse,
  WorktreeFileDiffResponse,
  WorktreeDiffArea,
  CommitFileDiffResponse,
  WorktreeSummary,
  ExpectedWorktree,
  WorktreeCleanupRemoval,
  WorktreeGraphState,
  RemoteSummary,
  StashSummary,
  StashFileDiffResponse,
  ImageDiff,
  ImagePreview,
} from '@ingit/rpc-contract'
import { runGit, GitCommandError, isNonFastForwardPushRejection, type GitRunOptions } from './git-command.js'
import { GitCommandScheduler } from './scheduler.js'
import { moveToTrash } from './trash.js'
import { CatFileProcess } from './cat-file-process.js'
import { CommitHydrator } from './hydrator.js'
import { parseRefs } from './parsers/ref-parser.js'
import { parseReflog } from './parsers/reflog-parser.js'
import { parseStatus } from './parsers/status-parser.js'
import { readWorktreeChanges } from './parsers/worktree-changes-parser.js'
import { parseCommitDiff, parseStashDiff } from './parsers/diff-tree-parser.js'
import { parseWorktreeList } from './parsers/worktree-list-parser.js'
import { estimateWorktreeCleanup, getWorktreeCleanupCandidates, inspectWorktreeForCleanup } from './worktree-cleanup.js'
import { streamCommitLineStats, streamRevList, streamRevListWithMeta } from './parsers/rev-list-parser.js'
import type { RevListEntry, RevListEntryWithMeta } from './parsers/rev-list-parser.js'
import { ZiggitRepo } from './ziggit-ffi.js'
import {
  createImagePreview,
  IMAGE_PREVIEW_MAX_BYTES,
  isPreviewableImagePath,
} from './image-preview.js'

export interface HeadState {
  kind: 'symbolic' | 'detached'
  refName?: string
  sha: string
}

export interface ResolvedRef {
  refName: string
  fullName: string
  sha: string
  kind: 'head' | 'remote' | 'tag' | 'other'
  remoteName?: string
  remoteBranch?: string
}

export interface RemoveWorktreeOptions extends WorktreeCleanupRemoval {
  /** Move a currently-open linked worktree's branch to the main worktree first. */
  moveCurrentBranchToMain?: boolean
  /** The state the cleanup preview showed. The cleanup-only options require it. */
  expectedWorktree?: ExpectedWorktree
  /** Cached session whose Git processes hold the linked directory open on Windows. */
  linkedSession?: RepoSession
}

export interface RemoveWorktreeResult {
  worktrees: WorktreeSummary[]
  /** The worktree the caller should open after removing its current one. */
  nextWorktreePath?: string
}

export class RepoSession {
  readonly repoId: string
  readonly rootPath: string
  readonly gitDir: string
  readonly head: HeadState
  readonly githubUrl: string | null
  readonly scheduler: GitCommandScheduler
  readonly catFile: CatFileProcess
  private readonly hydrator: CommitHydrator
  private readonly ziggit: ZiggitRepo | null
  private readonly forcePushEligibleBranches = new Map<string, string>()
  private readonly lineStats = new Map<string, { additions: number; deletions: number }>()
  private inProgressRebaseBranch: string | null = null
  private checkoutInProgress = false
  private closed = false

  private constructor(
    repoId: string,
    rootPath: string,
    gitDir: string,
    head: HeadState,
    githubUrl: string | null,
    scheduler: GitCommandScheduler,
    catFile: CatFileProcess,
    ziggit: ZiggitRepo | null,
  ) {
    this.repoId = repoId
    this.rootPath = rootPath
    this.gitDir = gitDir
    this.head = head
    this.githubUrl = githubUrl
    this.scheduler = scheduler
    this.catFile = catFile
    this.hydrator = new CommitHydrator(catFile)
    this.ziggit = ziggit
  }

  static async open(repoPath: string, options: { repoId?: string } = {}): Promise<RepoSession> {
    // Validate and resolve root path (no ziggit equivalent for --show-toplevel)
    const { stdout: toplevel } = await runGit(
      ['rev-parse', '--show-toplevel'],
      repoPath,
    )
    const rootPath = toplevel.trim()

    const { stdout: gitDirOut } = await runGit(
      ['rev-parse', '--git-dir'],
      rootPath,
    )
    const gitDir = gitDirOut.trim()

    // Prefer the ziggit FFI accelerator where it is available. Windows and
    // packages without a matching native library use regular git subprocesses.
    let ziggit: ZiggitRepo | null = null
    let headSha: string
    try {
      ziggit = new ZiggitRepo(rootPath)
      headSha = ziggit.revParseHeadFast()
    } catch {
      try { ziggit?.close() } catch { /* ignore a broken native library */ }
      ziggit = null
      const { stdout } = await runGit(['rev-parse', 'HEAD'], rootPath)
      headSha = stdout.trim()
    }

    // Determine if HEAD is symbolic or detached (no ziggit equivalent)
    let headRefName: string | undefined
    let headKind: 'symbolic' | 'detached' = 'detached'

    try {
      const { stdout: symRef } = await runGit(
        ['symbolic-ref', '--quiet', 'HEAD'],
        rootPath,
      )
      const trimmed = symRef.trim()
      if (trimmed) {
        headRefName = trimmed
        headKind = 'symbolic'
      }
    } catch {
      // detached HEAD — expected
    }

    const head: HeadState = {
      kind: headKind,
      sha: headSha,
      ...(headRefName ? { refName: headRefName } : {}),
    }

    // Resolve GitHub URL from origin remote.
    // Try ziggit FFI first; fall back to `git remote get-url` if the FFI errors
    // (the FFI has been observed to return code -1 on some repos).
    let githubUrl: string | null = null
    let raw: string | null = null
    let source = ziggit ? 'ffi' : 'git-subprocess'
    if (ziggit) {
      try {
        raw = ziggit.remoteGetUrl('origin').trim()
      } catch {
        raw = null
      }
    }
    if (raw === null) {
      source = 'git-subprocess'
      try {
        const { stdout } = await runGit(['remote', 'get-url', 'origin'], rootPath)
        raw = stdout.trim()
      } catch {
        raw = null
        source = 'failed'
      }
    }
    if (raw) {
      const sshMatch = raw.match(/git@github\.com:(.+?)(?:\.git)?$/)
      const httpsMatch = raw.match(/https?:\/\/github\.com\/(.+?)(?:\.git)?$/)
      if (sshMatch) githubUrl = `https://github.com/${sshMatch[1]}`
      else if (httpsMatch) githubUrl = `https://github.com/${httpsMatch[1]}`
    }
    console.log('[RepoSession.open]', rootPath, 'source:', source, 'raw:', JSON.stringify(raw), '→ githubUrl:', githubUrl)

    const repoId = options.repoId ?? randomBytes(4).toString('hex')
    const scheduler = new GitCommandScheduler(rootPath)
    const catFile = new CatFileProcess(rootPath)

    return new RepoSession(repoId, rootPath, gitDir, head, githubUrl, scheduler, catFile, ziggit)
  }

  private async isAncestor(ancestorSha: string, descendantSha: string): Promise<boolean> {
    const { code } = await runGit(
      ['merge-base', '--is-ancestor', ancestorSha, descendantSha],
      this.rootPath,
      { okCodes: [1, 128] },
    )
    return code === 0
  }

  private async inferRebasedSha(ref: RefSummary, refs: RefSummary[]): Promise<string | null> {
    if (
      ref.kind !== 'head'
      || (ref.ahead ?? 0) <= 0
      || (ref.behind ?? 0) <= 0
    ) {
      return null
    }

    const remoteRef = this.findTrackingRemoteRef(ref, refs)
    if (!remoteRef) return null

    const { stdout } = await runGit(
      ['reflog', 'show', '--max-count=100', '--format=%H%x09%gs', ref.name],
      this.rootPath,
    )
    const entries = stdout
      .split('\n')
      .map((line) => {
        const separator = line.indexOf('\t')
        return separator < 0
          ? null
          : { sha: line.slice(0, separator), subject: line.slice(separator + 1) }
      })
      .filter((entry): entry is { sha: string; subject: string } => entry !== null)

    for (let index = 0; index + 1 < entries.length; index += 1) {
      const rebased = entries[index]
      const previousTip = entries[index + 1]
      if (!rebased.subject.startsWith('rebase (finish):')) continue

      const [remoteWasInRewrittenHistory, rebaseStillInCurrentHistory] = await Promise.all([
        this.isAncestor(remoteRef.targetSha, previousTip.sha),
        this.isAncestor(rebased.sha, ref.targetSha),
      ])
      if (remoteWasInRewrittenHistory && rebaseStillInCurrentHistory) {
        return rebased.sha
      }
    }

    return null
  }

  async getRefs(): Promise<RefSummary[]> {
    const refs = await parseRefs(this.rootPath)
    const localBranches = new Map(
      refs
        .filter((ref) => ref.kind === 'head')
        .map((ref) => [ref.shortName, ref]),
    )

    await Promise.all([...this.forcePushEligibleBranches].map(async ([branchName, eligibleSha]) => {
      const ref = localBranches.get(branchName)
      if (!ref || !(await this.isAncestor(eligibleSha, ref.targetSha))) {
        this.forcePushEligibleBranches.delete(branchName)
        return
      }
      ref.forcePushEligible = true
    }))

    // The server may reconnect or restart while conflicts are being resolved,
    // and rebases may also be completed from a terminal. Recover those safely
    // from Git's durable branch reflog: the tracked remote tip must have been
    // part of the pre-rebase history, while the finished rebase must still be
    // part of the current history. Ordinary local/remote divergence fails that
    // test and therefore never exposes force push.
    await Promise.all([...localBranches].map(async ([branchName, ref]) => {
      if (this.forcePushEligibleBranches.has(branchName)) return
      const rebasedSha = await this.inferRebasedSha(ref, refs)
      if (!rebasedSha) return
      this.forcePushEligibleBranches.set(branchName, rebasedSha)
      ref.forcePushEligible = true
    }))

    return refs
  }

  async setRemoteUrl(name: string, expectedUrl: string, url: string): Promise<RemoteSummary[]> {
    const remote = (await this.getRemotes()).find((remote) => remote.name === name)
    if (!remote || remote.url !== expectedUrl) {
      throw new Error('The remote URL has changed. Reopen the repository before converting it.')
    }
    if (!/^(ssh:\/\/[^\s]+|[^\s@:]+@[^\s:]+:.+)$/.test(url) || /[\r\n]/.test(url)) {
      throw new Error('Enter a valid SSH remote URL.')
    }
    await runGit(['remote', 'set-url', '--', name, url], this.rootPath)
    return this.getRemotes()
  }

  async getRemotes(): Promise<RemoteSummary[]> {
    const { stdout } = await runGit(['remote'], this.rootPath)
    const names = stdout
      .split('\n')
      .map((name) => name.trim())
      .filter(Boolean)

    return Promise.all(names.map(async (name) => {
      const { stdout: url } = await runGit(['remote', 'get-url', name], this.rootPath)
      return { name, url: url.trim() }
    }))
  }

  /**
   * The remote Ingit writes when the user selects one. This is deliberately
   * repository-local: remote names are repository-specific, so a global value
   * would commonly point at a nonexistent remote.
   */
  async getDefaultRemote(): Promise<string | null> {
    const { stdout, code } = await runGit(
      ['config', '--local', '--get', 'remote.pushDefault'],
      this.rootPath,
      { okCodes: [1] },
    )
    return code === 0 ? stdout.trim() || null : null
  }

  /**
   * Keep Git's push and current-branch fetch defaults in sync with the remote
   * selected in the UI. The current branch is skipped for a detached HEAD,
   * while `remote.pushDefault` still persists the choice for later pushes.
   */
  async setDefaultRemote(name: string): Promise<void> {
    const remotes = await this.getRemotes()
    if (!remotes.some((remote) => remote.name === name)) {
      throw new Error(`Remote does not exist: ${name}`)
    }

    await runGit(['config', '--local', 'remote.pushDefault', name], this.rootPath)

    const { stdout: branchOut, code: branchCode } = await runGit(
      ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      this.rootPath,
      { okCodes: [1] },
    )
    if (branchCode !== 0) return

    const branch = branchOut.trim()
    if (!branch) return

    await runGit(['config', '--local', `branch.${branch}.remote`, name], this.rootPath)

    // Existing tracking branch names are preserved. New branches default to
    // tracking a branch of the same name once it exists on the selected remote.
    const { stdout: mergeOut, code: mergeCode } = await runGit(
      ['config', '--get', `branch.${branch}.merge`],
      this.rootPath,
      { okCodes: [1] },
    )
    if (mergeCode !== 0 || !mergeOut.trim()) {
      await runGit(['config', '--local', `branch.${branch}.merge`, `refs/heads/${branch}`], this.rootPath)
    }
  }

  async addRemote(name: string, url: string): Promise<RemoteSummary[]> {
    await runGit(['remote', 'add', name, url], this.rootPath)
    return this.getRemotes()
  }

  async removeRemote(name: string): Promise<RemoteSummary[]> {
    const remotes = await this.getRemotes()
    if (!remotes.some((remote) => remote.name === name)) {
      throw new Error(`Remote does not exist: ${name}`)
    }

    const defaultRemote = await this.getDefaultRemote()
    await runGit(['remote', 'remove', name], this.rootPath)
    const remainingRemotes = await this.getRemotes()

    if (defaultRemote === name) {
      const fallback = remainingRemotes.find((remote) => remote.name === 'origin') ?? remainingRemotes[0]
      if (fallback) {
        await this.setDefaultRemote(fallback.name)
      } else {
        await runGit(
          ['config', '--local', '--unset-all', 'remote.pushDefault'],
          this.rootPath,
          { okCodes: [1, 5] },
        )
      }
    }

    return remainingRemotes
  }

  async getWorktrees(): Promise<WorktreeSummary[]> {
    const { stdout } = await runGit(['worktree', 'list', '--porcelain', '-z'], this.rootPath)
    return parseWorktreeList(stdout, this.rootPath)
  }

  async getWorktreeCleanupCandidates(signal?: AbortSignal) {
    return getWorktreeCleanupCandidates(await this.getWorktrees(), signal)
  }

  async estimateWorktreeCleanup(paths: string[], signal?: AbortSignal) {
    const [worktrees, common] = await Promise.all([
      this.getWorktrees(),
      runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], this.rootPath, { signal }),
    ])
    return estimateWorktreeCleanup(worktrees, paths, common.stdout.replace(/\r?\n$/, ''), signal)
  }

  async removeWorktree(
    path: string,
    options: RemoveWorktreeOptions = {},
  ): Promise<RemoveWorktreeResult> {
    const requestedPath = resolve(path)
    const worktrees = await this.getWorktrees()
    const target = worktrees.find((worktree) => resolve(worktree.path) === requestedPath)

    if (!target) throw new Error(`Worktree is not registered: ${path}`)
    if ((options.allowUncommittedChanges || options.moveToTrash) && !options.expectedWorktree) {
      throw new Error('Only a reviewed cleanup can discard changes or move a worktree to the trash')
    }
    if (options.expectedWorktree) {
      const current = await inspectWorktreeForCleanup(target, worktrees)
      if (current.blockedReason) throw new Error(current.blockedReason)
      if (current.dirty && !options.allowUncommittedChanges) {
        throw new Error('Uncommitted changes appeared since the preview. Refresh to review it again.')
      }
      const expected = options.expectedWorktree
      if (current.registeredAt !== expected.registeredAt || current.headSha !== expected.headSha
        || current.branchRef !== expected.branchRef) {
        throw new Error('This checkout changed since the preview. Refresh to review it again.')
      }
    }
    if (!target.isCurrent) {
      if (target === worktrees[0]) throw new Error('The main worktree cannot be removed')
      if (options.linkedSession && resolve(options.linkedSession.rootPath) === requestedPath) {
        await options.linkedSession.closeForWorktreeRemoval()
      }
      if (options.moveToTrash) {
        await moveToTrash(target.path)
        // With its directory gone, this only deletes the checkout's private Git directory.
        try {
          await runGit(['worktree', 'remove', target.path], this.rootPath)
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err)
          throw new Error(`Moved ${target.path} to the trash, but Git could not unregister it. Run git worktree prune.\n${detail}`)
        }
        return { worktrees: await this.getWorktrees() }
      }
      // Keep Git's final cleanliness check consistent with the cleanup preview.
      const args = options.expectedWorktree ? ['-c', 'status.showUntrackedFiles=normal'] : []
      const force = options.allowUncommittedChanges ? ['--force'] : []
      // Large ignored directories can take minutes to delete on a hard drive.
      await runGit([...args, 'worktree', 'remove', ...force, target.path], this.rootPath, { timeout: 0 })
      return { worktrees: await this.getWorktrees() }
    }

    if (!options.moveCurrentBranchToMain) {
      throw new Error('Removing the current worktree requires moving its branch to the main worktree')
    }

    // `git worktree list` always reports the main worktree first. Unlike a
    // linked worktree, it is the repository itself and cannot be removed.
    const mainWorktree = worktrees[0]
    if (!mainWorktree || resolve(mainWorktree.path) === requestedPath) {
      throw new Error('The main worktree cannot be removed')
    }
    if (mainWorktree.bare) {
      throw new Error('The current branch cannot be moved into a bare main worktree')
    }
    if (!target.branchShortName) {
      throw new Error('The current worktree has a detached HEAD, so there is no branch to move')
    }
    if (target.locked) {
      const reason = target.lockedReason ? `: ${target.lockedReason}` : ''
      throw new Error(`The current worktree is locked${reason}`)
    }

    await this.assertWorktreeClean(target.path, 'current')
    await this.assertWorktreeClean(mainWorktree.path, 'main')

    const mainCheckoutChanged = mainWorktree.branchRef !== target.branchRef
    if (mainCheckoutChanged) {
      await runGit(
        ['checkout', '--ignore-other-worktrees', target.branchShortName],
        mainWorktree.path,
      )
    }

    // On Windows an open cat-file process keeps its working directory from
    // being deleted. Shut down this session only after every fallible
    // preflight and checkout has succeeded. SessionManager recreates it if the
    // final removal still fails.
    await this.closeForWorktreeRemoval()

    try {
      await runGit(['worktree', 'remove', target.path], mainWorktree.path)
    } catch (removeError) {
      if (mainCheckoutChanged) {
        try {
          await this.restoreWorktreeCheckout(mainWorktree)
        } catch (restoreError) {
          const removeMessage = removeError instanceof Error ? removeError.message : String(removeError)
          const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
          throw new Error(`${removeMessage}\nThe main worktree could not be restored: ${restoreMessage}`)
        }
      }
      throw removeError
    }

    return {
      worktrees: worktrees
        .filter((worktree) => resolve(worktree.path) !== requestedPath)
        .map((worktree) => ({
          ...worktree,
          isCurrent: resolve(worktree.path) === resolve(mainWorktree.path),
          ...(resolve(worktree.path) === resolve(mainWorktree.path)
            ? {
                branchRef: target.branchRef,
                branchShortName: target.branchShortName,
                headSha: target.headSha,
                detached: false,
              }
            : {}),
        })),
      nextWorktreePath: mainWorktree.path,
    }
  }

  private async assertWorktreeClean(path: string, label: 'current' | 'main'): Promise<void> {
    const { stdout } = await runGit(
      ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'],
      path,
    )
    if (stdout.length > 0) {
      throw new Error(
        `The ${label} worktree at '${path}' has uncommitted changes. Commit or stash them first.`,
      )
    }
  }

  private async restoreWorktreeCheckout(worktree: WorktreeSummary): Promise<void> {
    if (worktree.branchShortName) {
      await runGit(['checkout', '--ignore-other-worktrees', worktree.branchShortName], worktree.path)
      return
    }
    if (worktree.headSha) {
      await runGit(['checkout', '--detach', worktree.headSha], worktree.path)
      return
    }
    throw new Error(`The previous checkout at '${worktree.path}' has no commit to restore`)
  }

  private async closeForWorktreeRemoval(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.ziggit?.close()
    await this.catFile.closeAndWait()
  }

  get isClosed(): boolean {
    return this.closed
  }

  getStatus(): Promise<WorktreeStatusResponse> {
    return parseStatus(this.rootPath)
  }

  getWorktreeChanges(): Promise<WorktreeChangesResponse> {
    return readWorktreeChanges(this.rootPath)
  }

  /**
   * Read just enough state from every usable worktree to render its pending
   * changes in a shared graph. Paths are sorted so every RepoSession for the
   * same repository produces an identical ordering.
   */
  async getWorktreeGraphStates(): Promise<WorktreeGraphState[]> {
    const worktrees = await this.getWorktrees()
    const states = await Promise.all(worktrees.map(async (worktree): Promise<WorktreeGraphState | null> => {
      if (!worktree.headSha || worktree.bare || worktree.prunable) return null

      try {
        const changes = await readWorktreeChanges(worktree.path)
        const conflictedCount = new Set(
          changes.unstaged
            .filter((file) => file.status === 'U')
            .map((file) => file.path),
        ).size

        return {
          path: worktree.path,
          headSha: changes.headSha || worktree.headSha,
          ...(changes.branch || worktree.branchShortName
            ? { branch: changes.branch ?? worktree.branchShortName }
            : {}),
          changeCount: changes.staged.length + changes.unstaged.length,
          conflictedCount,
          ...(changes.mergeHeadShas ? { mergeHeadShas: changes.mergeHeadShas } : {}),
          ...(changes.rebaseHeadSha ? { rebaseHeadSha: changes.rebaseHeadSha } : {}),
        }
      } catch (err) {
        console.warn(`[RepoSession.getWorktreeGraphStates] Could not inspect ${worktree.path}:`, err)
        return null
      }
    }))

    return states
      .filter((state): state is WorktreeGraphState => state !== null)
      .sort((left, right) => left.path.localeCompare(right.path))
  }

  private async getGitImage(revision: string, path: string): Promise<ImagePreview | null> {
    if (!isPreviewableImagePath(path)) return null
    try {
      const object = `${revision}:${path}`
      const info = await this.catFile.info(object)
      if (!info || info.type !== 'blob' || info.size > IMAGE_PREVIEW_MAX_BYTES) return null
      const contents = await this.catFile.contents(object)
      return contents ? createImagePreview(contents.data, path) : null
    } catch {
      return null
    }
  }

  private async getWorktreeImage(path: string): Promise<ImagePreview | null> {
    if (!isPreviewableImagePath(path)) return null

    // RPC inputs must never turn image preview into an arbitrary local-file
    // reader. Keep paths inside the repository and refuse symlinks.
    const absolutePath = resolve(this.rootPath, path)
    const repositoryRelativePath = relative(this.rootPath, absolutePath)
    if (
      repositoryRelativePath === '..'
      || repositoryRelativePath.startsWith(`..${sep}`)
      || isAbsolute(repositoryRelativePath)
    ) {
      return null
    }

    try {
      const file = await lstat(absolutePath)
      if (!file.isFile() || file.size > IMAGE_PREVIEW_MAX_BYTES) return null
      return createImagePreview(await readFile(absolutePath), path)
    } catch {
      return null
    }
  }

  private async getWorktreeImageDiff(
    path: string,
    area: WorktreeDiffArea,
    oldPath?: string,
  ): Promise<ImageDiff | undefined> {
    if (!isPreviewableImagePath(path) && (!oldPath || !isPreviewableImagePath(oldPath))) {
      return undefined
    }

    const beforePath = oldPath ?? path
    const [before, after] = area === 'staged'
      ? await Promise.all([
          this.getGitImage('HEAD', beforePath),
          this.getGitImage('', path),
        ])
      : await Promise.all([
          this.getGitImage('', beforePath),
          this.getWorktreeImage(path),
        ])
    return before || after ? { before, after } : undefined
  }

  private async getCommitImageDiff(
    sha: string,
    path: string,
    oldPath?: string,
  ): Promise<ImageDiff | undefined> {
    if (!isPreviewableImagePath(path) && (!oldPath || !isPreviewableImagePath(oldPath))) {
      return undefined
    }
    const [before, after] = await Promise.all([
      this.getGitImage(`${sha}^`, oldPath ?? path),
      this.getGitImage(sha, path),
    ])
    return before || after ? { before, after } : undefined
  }

  async getStashes(options?: GitRunOptions): Promise<StashSummary[]> {
    const fieldSeparator = '\x1f'
    const recordSeparator = '\x1e'
    const format = [
      '%gd',
      '%H',
      '%P',
      '%ct',
      '%gs',
    ].join('%x1f') + '%x1e'
    const { stdout } = await runGit(['stash', 'list', `--format=${format}`], this.rootPath, options)

    return stdout
      .split(recordSeparator)
      .map((record) => record.trim())
      .filter((record) => record.length > 0)
      .flatMap((record) => {
        const [selector, sha, parents, createdAtText, ...messageParts] = record.split(fieldSeparator)
        const parentSha = parents?.split(' ')[0]
        const createdAt = Number(createdAtText)
        if (!selector || !sha || !parentSha || !Number.isFinite(createdAt)) return []
        return [{
          selector,
          sha,
          parentSha,
          message: messageParts.join(fieldSeparator).trim(),
          createdAt,
        }]
      })
  }

  async getStashDiff(stashSha: string): Promise<{
    changedPaths: Array<{ path: string; oldPath?: string; status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U' }>
    additions: number
    deletions: number
  }> {
    const stash = (await this.getStashes()).find((entry) => entry.sha === stashSha)
    if (!stash) throw new Error('Stash not found')
    return parseStashDiff(this.rootPath, stash.sha)
  }

  /** Patch for one file across both the tracked and untracked parts of a stash. */
  async getStashFileDiff(
    stashSha: string,
    path: string,
    oldPath?: string,
  ): Promise<StashFileDiffResponse> {
    const stash = (await this.getStashes()).find((entry) => entry.sha === stashSha)
    if (!stash) throw new Error('Stash not found')

    const pathspec = oldPath ? [oldPath, path] : [path]
    const [{ stdout: trackedPatch }, untrackedParent] = await Promise.all([
      runGit(
        ['diff', '-r', '--no-ext-diff', '-M', '-C', '-p', `${stash.sha}^1`, stash.sha, '--', ...pathspec],
        this.rootPath,
      ),
      runGit(
        ['rev-parse', '--verify', `${stash.sha}^3`],
        this.rootPath,
        { okCodes: [1, 128] },
      ),
    ])

    let untrackedPatch = ''
    if (untrackedParent.code === 0) {
      const { stdout } = await runGit(
        ['diff-tree', '-r', '--root', '--no-commit-id', '-M', '-C', '-p', untrackedParent.stdout.trim(), '--', ...pathspec],
        this.rootPath,
      )
      untrackedPatch = stdout
    }

    const patchText = [trackedPatch, untrackedPatch]
      .filter((patch) => patch.length > 0)
      .join('\n')
    const [before, trackedAfter, untrackedAfter] = await Promise.all([
      this.getGitImage(`${stash.sha}^1`, oldPath ?? path),
      this.getGitImage(stash.sha, path),
      this.getGitImage(`${stash.sha}^3`, path),
    ])
    const after = trackedAfter ?? untrackedAfter
    const imageDiff = before || after ? { before, after } : undefined
    return {
      sha: stash.sha,
      path,
      patchText,
      isBinary: /^Binary files .* differ$/m.test(patchText),
      ...(imageDiff ? { imageDiff } : {}),
    }
  }

  /** Stash tracked and untracked worktree changes, then return fresh sidebar state. */
  async stash(message?: string): Promise<{
    message: string
    stashes: StashSummary[]
    changes: WorktreeChangesResponse
  }> {
    const args = ['stash', 'push', '--include-untracked']
    const trimmedMessage = message?.trim()
    if (trimmedMessage) args.push('-m', trimmedMessage)
    const { stdout, stderr } = await runGit(args, this.rootPath)
    const [stashes, changes] = await Promise.all([
      this.getStashes(),
      this.getWorktreeChanges(),
    ])
    return {
      message: (stdout + stderr).trim(),
      stashes,
      changes,
    }
  }

  /** Restore a stash without dropping it, matching Ungit's safe apply behavior. */
  async applyStash(stashSha: string): Promise<{
    message: string
    stashes: StashSummary[]
    changes: WorktreeChangesResponse
  }> {
    const stash = (await this.getStashes()).find((entry) => entry.sha === stashSha)
    if (!stash) throw new Error('Stash not found')

    const { stdout, stderr } = await runGit(['stash', 'apply', stash.sha], this.rootPath)
    const [stashes, changes] = await Promise.all([
      this.getStashes(),
      this.getWorktreeChanges(),
    ])
    return {
      message: (stdout + stderr).trim(),
      stashes,
      changes,
    }
  }

  /** Permanently remove a stash after resolving its current reflog selector. */
  async dropStash(stashSha: string): Promise<{
    message: string
    stashes: StashSummary[]
    changes: WorktreeChangesResponse
  }> {
    const stash = (await this.getStashes()).find((entry) => entry.sha === stashSha)
    if (!stash) throw new Error('Stash not found')

    const { stdout, stderr } = await runGit(['stash', 'drop', stash.selector], this.rootPath)
    const [stashes, changes] = await Promise.all([
      this.getStashes(),
      this.getWorktreeChanges(),
    ])
    return {
      message: (stdout + stderr).trim(),
      stashes,
      changes,
    }
  }

  /** Stage the given paths into the index. Returns the fresh worktree state. */
  async stageFiles(paths: string[]): Promise<WorktreeChangesResponse> {
    if (paths.length > 0) {
      // `git add` stages modifications, additions and deletions for each path.
      await runGit(['add', '--', ...paths], this.rootPath)
    }
    return this.getWorktreeChanges()
  }

  /** Remove the given paths from the index, keeping worktree changes. */
  async unstageFiles(paths: string[]): Promise<WorktreeChangesResponse> {
    if (paths.length > 0) {
      await runGit(['restore', '--staged', '--', ...paths], this.rootPath)
    }
    return this.getWorktreeChanges()
  }

  async stageAll(): Promise<WorktreeChangesResponse> {
    await runGit(['add', '-A'], this.rootPath)
    return this.getWorktreeChanges()
  }

  async unstageAll(): Promise<WorktreeChangesResponse> {
    // Mixed reset of the index back to HEAD — unstages everything, keeps the
    // worktree untouched.
    await runGit(['reset', '--quiet'], this.rootPath)
    return this.getWorktreeChanges()
  }

  /** Permanently restore paths to HEAD, removing additions that are not in HEAD. */
  async discardFiles(paths: string[]): Promise<WorktreeChangesResponse> {
    const requested = [...new Set(paths.filter((path) => path.length > 0))]
    if (requested.length === 0) return this.getWorktreeChanges()

    // Literal pathspecs prevent filenames containing glob metacharacters from
    // causing changes in any neighboring files.
    const pathspecs = requested.map((path) => `:(literal)${path}`)

    // First put the index back at HEAD. Staged additions become untracked,
    // while tracked files can then be restored from the reset index.
    await runGit(['reset', '--quiet', 'HEAD', '--', ...pathspecs], this.rootPath)

    const { stdout: trackedOutput } = await runGit(
      ['ls-files', '-z', '--', ...pathspecs],
      this.rootPath,
    )
    const trackedPaths = trackedOutput.split('\0').filter(Boolean)
    if (trackedPaths.length > 0) {
      await runGit(
        ['restore', '--worktree', '--', ...trackedPaths.map((path) => `:(literal)${path}`)],
        this.rootPath,
      )
    }

    // Anything left under the requested paths is an untracked addition.
    // Ignored files remain untouched.
    await runGit(['clean', '-f', '-d', '--', ...pathspecs], this.rootPath)
    return this.getWorktreeChanges()
  }

  /** Permanently discard every staged, unstaged, and untracked worktree change. */
  async discardAll(): Promise<WorktreeChangesResponse> {
    const changes = await this.getWorktreeChanges()
    const paths = [...changes.staged, ...changes.unstaged]
      .flatMap((file) => file.oldPath ? [file.path, file.oldPath] : [file.path])
    return this.discardFiles(paths)
  }

  /** Patch for a single worktree file, either its staged or its unstaged half. */
  async getWorktreeFileDiff(
    path: string,
    area: WorktreeDiffArea,
    oldPath?: string,
  ): Promise<WorktreeFileDiffResponse> {
    let patchText: string
    if (area === 'staged') {
      // For renames/copies both paths must be in the pathspec or git shows
      // the rename as an unrelated delete + add.
      const pathspec = oldPath ? [oldPath, path] : [path]
      const { stdout } = await runGit(['diff', '--cached', '--', ...pathspec], this.rootPath)
      patchText = stdout
    } else {
      const { stdout: tracked } = await runGit(['ls-files', '--', path], this.rootPath)
      if (tracked.trim().length > 0) {
        const { stdout } = await runGit(['diff', '--', path], this.rootPath)
        patchText = stdout
      } else {
        // Untracked file: there is nothing in the index to diff against, so
        // synthesize an all-added patch. --no-index exits 1 when files differ.
        const { stdout } = await runGit(
          ['diff', '--no-index', '--', process.platform === 'win32' ? 'NUL' : '/dev/null', path],
          this.rootPath,
          { okCodes: [1] },
        )
        patchText = stdout
      }
    }
    const imageDiff = await this.getWorktreeImageDiff(path, area, oldPath)
    return {
      path,
      area,
      patchText,
      isBinary: /^Binary files .* differ$/m.test(patchText),
      ...(imageDiff ? { imageDiff } : {}),
    }
  }

  /**
   * Commit the index. With `noVerify` the pre-commit and commit-msg hooks are
   * skipped (git commit --no-verify). With `amend` the staged changes and
   * message replace the previous commit (git commit --amend) rather than
   * creating a new one.
   */
  async commit(
    message: string,
    opts: { noVerify?: boolean; amend?: boolean } = {},
  ): Promise<{ headSha: string; changes: WorktreeChangesResponse }> {
    const args = ['commit', '-m', message]
    if (opts.amend) args.push('--amend')
    if (opts.noVerify) args.push('--no-verify')
    try {
      // Hooks can legitimately take a while (linters, test suites).
      await runGit(args, this.rootPath, { timeout: 120_000 })
    } catch (err) {
      if (err instanceof GitCommandError) {
        // Hook failures usually print to stdout, git's own errors to stderr —
        // surface both so the user sees why the commit was rejected.
        const detail = [err.stdout, err.stderr]
          .map((t) => t.trim())
          .filter((t) => t.length > 0)
          .join('\n')
        throw new Error(detail || err.message)
      }
      throw err
    }
    const [headSha, changes] = await Promise.all([
      this.getHeadSha(),
      this.getWorktreeChanges(),
    ])
    return { headSha, changes }
  }

  async getCommitDetail(sha: string): Promise<CommitDetailResponse> {
    const [commit, isPushed] = await Promise.all([
      this.hydrator.hydrateCommit(sha),
      this.isCommitPushed(sha),
    ])
    return { ...commit, isPushed }
  }

  private async isCommitPushed(sha: string): Promise<boolean> {
    try {
      const { stdout } = await runGit(['branch', '-r', '--contains', sha], this.rootPath)
      return stdout
        .split('\n')
        .map((line) => line.replace(/^\*?\s*/, '').trim())
        .some((ref) => ref.length > 0 && !/\/HEAD(?:\s|$)/.test(ref))
    } catch {
      return false
    }
  }

  getCommitDiff(sha: string): Promise<{ changedPaths: Array<{ path: string; oldPath?: string; status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U' }>; additions: number; deletions: number }> {
    return parseCommitDiff(this.rootPath, sha)
  }

  /** Patch for a single file as changed by a commit. */
  async getCommitFileDiff(
    sha: string,
    path: string,
    oldPath?: string,
  ): Promise<CommitFileDiffResponse> {
    const pathspec = oldPath ? [oldPath, path] : [path]
    const { stdout: patchText } = await runGit(
      ['diff-tree', '-r', '--root', '--no-commit-id', '-M', '-C', '-p', sha, '--', ...pathspec],
      this.rootPath,
    )
    const imageDiff = await this.getCommitImageDiff(sha, path, oldPath)
    return {
      sha,
      path,
      patchText,
      isBinary: /^Binary files .* differ$/m.test(patchText),
      ...(imageDiff ? { imageDiff } : {}),
    }
  }

  private async getHeadSha(): Promise<string> {
    const { stdout } = await runGit(['rev-parse', 'HEAD'], this.rootPath)
    return stdout.trim()
  }

  async resolveRef(ref: string, options?: GitRunOptions): Promise<ResolvedRef | null> {
    try {
      const [{ stdout: shaOut }, { stdout: fullNameOut }] = await Promise.all([
        runGit(['rev-parse', '--verify', `${ref}^{commit}`], this.rootPath, options),
        runGit(['rev-parse', '--symbolic-full-name', ref], this.rootPath, options),
      ])

      const sha = shaOut.trim()
      const fullName = fullNameOut.trim()
      let kind: ResolvedRef['kind'] = 'other'
      let remoteName: string | undefined
      let remoteBranch: string | undefined

      if (fullName.startsWith('refs/heads/')) {
        kind = 'head'
      } else if (fullName.startsWith('refs/remotes/')) {
        kind = 'remote'
        const remotePath = fullName.slice('refs/remotes/'.length)
        const [remote, ...branchParts] = remotePath.split('/')
        remoteName = remote
        remoteBranch = branchParts.join('/')
      } else if (fullName.startsWith('refs/tags/')) {
        kind = 'tag'
      }

      return { refName: ref, fullName, sha, kind, remoteName, remoteBranch }
    } catch {
      return null
    }
  }

  private async getCommitParents(sha: string): Promise<string[]> {
    const commit = await this.getCommitDetail(sha)
    return commit.parents
  }

  private async assertNonMergeCommitActionSupported(sha: string): Promise<void> {
    const parents = await this.getCommitParents(sha)
    if (parents.length > 1) {
      throw new Error('Cherry-pick and revert are not supported for merge commits yet')
    }
  }

  private async getStashTip(options: GitRunOptions): Promise<string | null> {
    const { stdout, code } = await runGit(
      ['rev-parse', '--verify', '--quiet', 'refs/stash'],
      this.rootPath,
      { ...options, okCodes: [1, 128] },
    )
    return code === 0 ? stdout.trim() || null : null
  }

  /**
   * Move the complete worktree aside before checkout. Git's `checkout -m`
   * refuses to run when the index contains staged changes, while Ungit's
   * stash/checkout/pop flow handles staged and unstaged work uniformly.
   */
  private async createCheckoutAutoStash(ref: string, options: GitRunOptions): Promise<string | null> {
    const previousTip = await this.getStashTip(options)
    await runGit([
      'stash',
      'push',
      '--include-untracked',
      '-m',
      `ingit auto-stash before checkout ${ref}`,
    ], this.rootPath, options)
    const nextTip = await this.getStashTip(options)
    return nextTip && nextTip !== previousTip ? nextTip : null
  }

  private async restoreCheckoutAutoStash(stashSha: string, options: GitRunOptions): Promise<void> {
    const stash = (await this.getStashes(options)).find((entry) => entry.sha === stashSha)
    if (!stash) {
      throw new Error(`Temporary checkout stash ${stashSha.slice(0, 8)} was not found`)
    }
    // Match Ungit: a normal pop migrates the file changes without requiring
    // the destination branch's index to have the same shape as the source.
    await runGit(['stash', 'pop', stash.selector], this.rootPath, options)
  }

  private gitErrorDetail(err: unknown): string {
    if (!(err instanceof GitCommandError)) {
      return err instanceof Error ? err.message : String(err)
    }
    return [err.stdout, err.stderr]
      .map((text) => text.trim())
      .filter((text) => text.length > 0)
      .join('\n') || err.message
  }

  /** Checkout always operates in this session's path, even when another worktree uses the branch. */
  async checkout(ref: string, onProgress?: GitRunOptions['onProgress']): Promise<void> {
    if (this.checkoutInProgress) throw new Error('A checkout is already running in this worktree.')
    this.checkoutInProgress = true
    try {
      await this.checkoutWithAutoStash(ref, { onProgress })
    } finally {
      this.checkoutInProgress = false
    }
  }

  private async checkoutWithAutoStash(ref: string, options: GitRunOptions): Promise<void> {
    const resolved = await this.resolveRef(ref, options)
    const autoStashSha = await this.createCheckoutAutoStash(ref, options)
    let switched = false

    try {
      if (resolved?.kind === 'remote') {
        const localBranchName = resolved.remoteBranch
        if (!localBranchName) {
          throw new Error(`Cannot checkout remote ref ${ref}`)
        }

        await runGit([
          'checkout',
          '--progress',
          '--ignore-other-worktrees',
          '-B',
          localBranchName,
          ref,
        ], this.rootPath, options)
        switched = true
        await runGit(['branch', `--set-upstream-to=${ref}`, localBranchName], this.rootPath, options)
      } else {
        // Use git CLI — ziggit FFI only does tree checkout without switching HEAD.
        // The worktree is clean while the auto-stash is held, so checkout can
        // switch branches even when the user originally had staged files.
        await runGit([
          'checkout',
          '--progress',
          '--ignore-other-worktrees',
          ref,
        ], this.rootPath, options)
        switched = true
      }
    } catch (checkoutErr) {
      if (autoStashSha) {
        try {
          await this.restoreCheckoutAutoStash(autoStashSha, options)
        } catch (restoreErr) {
          throw new Error(
            `${switched ? `Switched to ${ref}, but checkout setup failed` : `Checkout of ${ref} failed`}: ${this.gitErrorDetail(checkoutErr)}\n`
            + `The original changes could not be restored automatically and remain safe in stash ${autoStashSha.slice(0, 8)}: ${this.gitErrorDetail(restoreErr)}`,
          )
        }
      }
      throw checkoutErr
    }

    if (autoStashSha) {
      try {
        await this.restoreCheckoutAutoStash(autoStashSha, options)
      } catch (restoreErr) {
        throw new Error(
          `Switched to ${ref}, but the original changes could not be restored automatically. `
          + `They remain safe in stash ${autoStashSha.slice(0, 8)}: ${this.gitErrorDetail(restoreErr)}`,
        )
      }
    }
  }

  async cherryPick(sha: string): Promise<{ message: string; headSha: string }> {
    await this.assertNonMergeCommitActionSupported(sha)
    const { stdout, stderr } = await runGit(['cherry-pick', sha], this.rootPath)
    return {
      message: (stdout + stderr).trim(),
      headSha: await this.getHeadSha(),
    }
  }

  async revert(sha: string): Promise<{ message: string; headSha: string }> {
    await this.assertNonMergeCommitActionSupported(sha)
    const { stdout, stderr } = await runGit(['revert', '--no-edit', sha], this.rootPath)
    return {
      message: (stdout + stderr).trim(),
      headSha: await this.getHeadSha(),
    }
  }

  async uncommit(sha: string): Promise<{ message: string; headSha: string }> {
    const headSha = await this.getHeadSha()
    if (sha !== headSha) {
      throw new Error('Uncommit is only supported for the current HEAD commit')
    }

    const parents = await this.getCommitParents(sha)
    const parentSha = parents[0]
    if (!parentSha) {
      throw new Error('Uncommit is not supported for the initial commit yet')
    }

    const { stdout, stderr } = await runGit(['reset', '--mixed', parentSha], this.rootPath)
    return {
      message: (stdout + stderr).trim() || `Reset HEAD to ${parentSha.slice(0, 8)}`,
      headSha: await this.getHeadSha(),
    }
  }

  /**
   * Replace the first-parent range from `oldestSha` through HEAD with one
   * commit. Building the commit directly from HEAD's tree keeps any existing
   * staged and unstaged work intact: only the checked-out branch ref moves.
   */
  async squash(oldestSha: string, message: string): Promise<{ message: string; headSha: string }> {
    const subject = message.trim()
    if (!subject) {
      throw new Error('A commit message is required to squash commits')
    }

    const { stdout: branchOut, code: branchCode } = await runGit(
      ['symbolic-ref', '--quiet', 'HEAD'],
      this.rootPath,
      { okCodes: [1] },
    )
    const branchRef = branchOut.trim()
    if (branchCode !== 0 || !branchRef) {
      throw new Error('Squash is only supported on a checked-out branch')
    }

    const headSha = await this.getHeadSha()
    const { stdout: firstParentOut } = await runGit(
      ['rev-list', '--first-parent', headSha],
      this.rootPath,
    )
    const firstParentHistory = firstParentOut.split('\n').filter(Boolean)
    const oldestIndex = firstParentHistory.indexOf(oldestSha)
    if (oldestIndex < 0) {
      throw new Error('The selected commit is not on the current branch first-parent history')
    }

    const squashedShas = firstParentHistory.slice(0, oldestIndex + 1)
    if (squashedShas.length < 2) {
      throw new Error('Select an older commit to squash at least two commits')
    }

    const parentsByCommit = await Promise.all(
      squashedShas.map((sha) => this.getCommitParents(sha)),
    )
    if (parentsByCommit.some((parents) => parents.length > 1)) {
      throw new Error('Squashing a range containing merge commits is not supported yet')
    }

    const oldestParents = parentsByCommit[parentsByCommit.length - 1] ?? []
    const parentSha = oldestParents[0]
    const [{ stdout: treeOut }, { stdout: authorOut }] = await Promise.all([
      runGit(['rev-parse', `${headSha}^{tree}`], this.rootPath),
      runGit(['show', '-s', '--format=%an%x00%ae%x00%aI', oldestSha], this.rootPath),
    ])
    const [authorName = '', authorEmail = '', authorDate = ''] = authorOut.trim().split('\0')

    const commitArgs = [
      'commit-tree',
      treeOut.trim(),
      ...(parentSha ? ['-p', parentSha] : []),
      '-m',
      subject,
    ]
    const { stdout: commitOut } = await runGit(commitArgs, this.rootPath, {
      env: {
        GIT_AUTHOR_NAME: authorName,
        GIT_AUTHOR_EMAIL: authorEmail,
        GIT_AUTHOR_DATE: authorDate,
      },
    })
    const squashedSha = commitOut.trim()

    // Compare-and-swap protects against moving a branch that changed while the
    // replacement commit was being prepared.
    await runGit(
      ['update-ref', '-m', `squash: ${subject}`, branchRef, squashedSha, headSha],
      this.rootPath,
    )

    return {
      message: `Squashed ${squashedShas.length} commits into ${squashedSha.slice(0, 8)}`,
      headSha: squashedSha,
    }
  }

  async mergeRef(ref: string): Promise<{ message: string; headSha: string }> {
    const resolved = await this.resolveRef(ref)
    if (!resolved || resolved.kind === 'tag' || resolved.kind === 'other') {
      throw new Error(`Cannot merge ref ${ref}`)
    }

    if (resolved.kind === 'remote') {
      if (!resolved.remoteName || !resolved.remoteBranch) {
        throw new Error(`Cannot fetch remote ref ${ref}`)
      }
      await runGit(['fetch', resolved.remoteName, resolved.remoteBranch], this.rootPath)
    }

    let stdout: string
    let stderr: string
    try {
      const result = await runGit(['merge', '--no-ff', '--no-edit', ref], this.rootPath)
      stdout = result.stdout
      stderr = result.stderr
    } catch (err) {
      if (err instanceof GitCommandError) {
        const detail = [err.stdout, err.stderr]
          .map((t) => t.trim())
          .filter((t) => t.length > 0)
          .join('\n')
        throw new Error(detail || err.message)
      }
      throw err
    }
    return {
      message: (stdout + stderr).trim(),
      headSha: await this.getHeadSha(),
    }
  }

  async rebaseRef(ref: string): Promise<{ message: string; headSha: string }> {
    const resolved = await this.resolveRef(ref)
    if (!resolved || resolved.kind === 'tag' || resolved.kind === 'other') {
      throw new Error(`Cannot rebase onto ref ${ref}`)
    }

    const status = await this.getStatus()
    if (!status.branch) {
      throw new Error('Cannot rebase with detached HEAD')
    }
    const branchName = status.branch
    const headBefore = status.headSha || await this.getHeadSha()

    if (resolved.kind === 'remote') {
      if (!resolved.remoteName || !resolved.remoteBranch) {
        throw new Error(`Cannot fetch remote ref ${ref}`)
      }
      await runGit(['fetch', resolved.remoteName, resolved.remoteBranch], this.rootPath)
    }

    let stdout: string
    let stderr: string
    this.inProgressRebaseBranch = null
    try {
      // Let Git own the complete auto-stash lifecycle. In particular, it
      // keeps the temporary stash attached to a conflicted rebase and restores
      // it after either `rebase --continue` or `rebase --abort`.
      const result = await runGit(['rebase', '--autostash', ref], this.rootPath)
      stdout = result.stdout
      stderr = result.stderr
    } catch (err) {
      if (err instanceof GitCommandError) {
        try {
          const changes = await this.getWorktreeChanges()
          this.inProgressRebaseBranch = changes.rebaseHeadSha ? branchName : null
        } catch {
          this.inProgressRebaseBranch = null
        }
        const detail = [err.stdout, err.stderr]
          .map((t) => t.trim())
          .filter((t) => t.length > 0)
          .join('\n')
        throw new Error(detail || err.message)
      }
      throw err
    }

    const headSha = await this.getHeadSha()
    const historyRewritten = headSha !== headBefore
      && !(await this.isAncestor(headBefore, headSha))
    if (historyRewritten) {
      this.forcePushEligibleBranches.set(branchName, headSha)
    } else if (headSha !== headBefore) {
      // A fast-forward rebase does not rewrite history and cannot justify a
      // later force push, even if this branch was eligible before.
      this.forcePushEligibleBranches.delete(branchName)
    }
    this.inProgressRebaseBranch = null

    return {
      message: (stdout + stderr).trim(),
      headSha,
    }
  }

  async abortOperation(operation: 'merge' | 'rebase'): Promise<{ message: string; headSha: string; changes: WorktreeChangesResponse }> {
    const args = operation === 'merge'
      ? ['merge', '--abort']
      : ['rebase', '--abort']

    let stdout: string
    let stderr: string
    try {
      const result = await runGit(args, this.rootPath)
      stdout = result.stdout
      stderr = result.stderr
    } catch (err) {
      if (err instanceof GitCommandError) {
        const detail = [err.stdout, err.stderr]
          .map((t) => t.trim())
          .filter((t) => t.length > 0)
          .join('\n')
        throw new Error(detail || err.message)
      }
      throw err
    }

    const [headSha, changes] = await Promise.all([
      this.getHeadSha(),
      this.getWorktreeChanges(),
    ])
    if (operation === 'rebase') this.inProgressRebaseBranch = null
    return {
      message: (stdout + stderr).trim() || `Aborted ${operation}`,
      headSha,
      changes,
    }
  }

  async continueOperation(operation: 'merge' | 'rebase'): Promise<{ message: string; headSha: string; changes: WorktreeChangesResponse }> {
    const args = operation === 'merge'
      ? ['merge', '--continue']
      : ['rebase', '--continue']
    const rebaseBranch = operation === 'rebase' ? this.inProgressRebaseBranch : null

    let stdout: string
    let stderr: string
    try {
      // Both commands open an editor to confirm the commit message; force a
      // no-op editor so the server-side git never blocks waiting for one.
      const result = await runGit(args, this.rootPath, { env: { GIT_EDITOR: 'true' } })
      stdout = result.stdout
      stderr = result.stderr
    } catch (err) {
      if (err instanceof GitCommandError) {
        const detail = [err.stdout, err.stderr]
          .map((t) => t.trim())
          .filter((t) => t.length > 0)
          .join('\n')
        throw new Error(detail || err.message)
      }
      throw err
    }

    const [headSha, changes] = await Promise.all([
      this.getHeadSha(),
      this.getWorktreeChanges(),
    ])
    if (operation === 'rebase') {
      if (rebaseBranch) this.forcePushEligibleBranches.set(rebaseBranch, headSha)
      this.inProgressRebaseBranch = null
    }
    return {
      message: (stdout + stderr).trim() || `Continued ${operation}`,
      headSha,
      changes,
    }
  }

  async moveRef(ref: string, sha: string): Promise<{ message: string }> {
    const resolved = await this.resolveRef(ref)
    if (!resolved || (resolved.kind !== 'head' && resolved.kind !== 'tag')) {
      throw new Error('Only local branches and tags can be moved')
    }

    if (resolved.kind === 'tag') {
      const { stdout, stderr } = await runGit(['tag', '--force', ref, sha], this.rootPath)
      return {
        message: (stdout + stderr).trim() || `Moved tag ${ref} to ${sha.slice(0, 8)}`,
      }
    }

    const status = await this.getStatus()
    const isCurrent = !!status.branch && resolved.refName === status.branch
    const { stdout, stderr } = isCurrent
      ? await runGit(['reset', '--hard', sha], this.rootPath)
      : await runGit(['branch', '-f', ref, sha], this.rootPath)
    this.forcePushEligibleBranches.delete(resolved.fullName.slice('refs/heads/'.length))
    return {
      message: (stdout + stderr).trim() || `Moved ${ref} to ${sha.slice(0, 8)}`,
    }
  }

  private remoteShortNameFromUpstream(upstream?: string): string | null {
    if (!upstream) return null
    if (upstream.startsWith('refs/remotes/')) {
      return upstream.slice('refs/remotes/'.length)
    }
    return upstream
  }

  private findTrackingRemoteRef(localRef: RefSummary, refs: RefSummary[]): RefSummary | null {
    const upstreamShortName = this.remoteShortNameFromUpstream(localRef.upstream)
    if (upstreamShortName) {
      return refs.find((ref) => ref.kind === 'remote' && ref.shortName === upstreamShortName) ?? null
    }

    const originMatch = refs.find((ref) => ref.kind === 'remote' && ref.shortName === `origin/${localRef.shortName}`)
    if (originMatch) return originMatch

    const suffixMatches = refs.filter(
      (ref) => ref.kind === 'remote' && ref.shortName.endsWith(`/${localRef.shortName}`),
    )
    return suffixMatches.length === 1 ? suffixMatches[0] : null
  }

  private async getCurrentUpstreamRef(): Promise<string | null> {
    try {
      const { stdout } = await runGit(
        ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
        this.rootPath,
      )
      return stdout.trim() || null
    } catch {
      return null
    }
  }

  async resetBranch(ref: string): Promise<{ message: string; headSha: string }> {
    const refs = await this.getRefs()
    const localRef = refs.find((item) => item.kind === 'head' && item.shortName === ref)
    if (!localRef) {
      throw new Error('Only local branches can be reset')
    }

    const remoteRef = this.findTrackingRemoteRef(localRef, refs)
    if (!remoteRef) {
      throw new Error(`No remote tracking ref found for ${ref}`)
    }

    const targetRef = remoteRef.shortName
    const { stdout, stderr } = localRef.isCurrent
      ? await runGit(['reset', '--hard', targetRef], this.rootPath)
      : await runGit(['branch', '-f', ref, targetRef], this.rootPath)
    this.forcePushEligibleBranches.delete(localRef.shortName)

    return {
      message: (stdout + stderr).trim() || `Reset ${ref} to ${targetRef}`,
      headSha: await this.getHeadSha(),
    }
  }

  async push(ref: string, remote = 'origin', force = false): Promise<string> {
    // No ziggit C-API for push yet — use git CLI.
    // `--force-with-lease` overwrites a rewritten branch (e.g. right after a
    // rebase) but still refuses if the remote moved in a way we haven't fetched,
    // so it won't clobber someone else's commits.
    const resolved = await this.resolveRef(ref)
    const branchName = resolved?.kind === 'head'
      ? resolved.fullName.slice('refs/heads/'.length)
      : null
    if (force) {
      let eligibleSha = branchName
        ? this.forcePushEligibleBranches.get(branchName)
        : undefined
      if (!eligibleSha && branchName) {
        await this.getRefs()
        eligibleSha = this.forcePushEligibleBranches.get(branchName)
      }
      if (!resolved || !branchName || !eligibleSha || !(await this.isAncestor(eligibleSha, resolved.sha))) {
        if (branchName) this.forcePushEligibleBranches.delete(branchName)
        throw new Error('Force push is only available after a rebase or non-fast-forward push rejection')
      }
    }
    const pushRef = resolved?.kind === 'tag' ? `refs/tags/${ref}` : ref
    const args = force
      ? ['push', '--force-with-lease', remote, pushRef]
      : ['push', remote, pushRef]
    let stdout: string
    let stderr: string
    try {
      const result = await runGit(args, this.rootPath)
      stdout = result.stdout
      stderr = result.stderr
    } catch (err) {
      if (
        !force
        && resolved
        && branchName
        && err instanceof GitCommandError
        && isNonFastForwardPushRejection(`${err.stdout}\n${err.stderr}`)
      ) {
        // The client only offers the destructive follow-up after this exact
        // rejection. Remember the attempted tip so a later force request is
        // still rejected if the branch is moved elsewhere first.
        this.forcePushEligibleBranches.set(branchName, resolved.sha)
      }
      throw err
    }
    if (branchName) this.forcePushEligibleBranches.delete(branchName)
    return (stdout + stderr).trim()
  }

  async fetch(remote?: string): Promise<{ message: string; headSha: string; fastForwarded: boolean }> {
    const headBefore = await this.getHeadSha()
    const messages: string[] = []

    const fetchArgs = remote
      ? ['fetch', '--prune', remote]
      : ['fetch', '--all', '--prune']
    const fetchResult = await runGit(fetchArgs, this.rootPath, { timeout: 120_000 })
    const fetchMessage = (fetchResult.stdout + fetchResult.stderr).trim()
    if (fetchMessage) messages.push(fetchMessage)

    const upstream = await this.getCurrentUpstreamRef()
    if (!upstream || remote && !upstream.startsWith(`${remote}/`)) {
      return {
        message: messages.join('\n') || (remote ? `Fetched ${remote}` : 'Fetched remotes'),
        headSha: await this.getHeadSha(),
        fastForwarded: false,
      }
    }

    try {
      const mergeResult = await runGit(['merge', '--ff-only', upstream], this.rootPath)
      const mergeMessage = (mergeResult.stdout + mergeResult.stderr).trim()
      if (mergeMessage) messages.push(mergeMessage)
    } catch (err) {
      if (!(err instanceof GitCommandError)) throw err
      const detail = (err.stdout + err.stderr).trim()
      messages.push(detail ? `Fast-forward skipped: ${detail}` : `Fast-forward skipped for ${upstream}`)
    }

    const headSha = await this.getHeadSha()
    return {
      message: messages.join('\n') || (remote ? `Fetched ${remote}` : 'Fetched remotes'),
      headSha,
      fastForwarded: headSha !== headBefore,
    }
  }

  async createBranch(name: string, sha: string): Promise<{ message: string }> {
    const { stdout, stderr } = await runGit(['branch', name, sha], this.rootPath)
    return {
      message: (stdout + stderr).trim() || `Created branch ${name} at ${sha.slice(0, 8)}`,
    }
  }

  async createTag(name: string, sha: string): Promise<{ message: string }> {
    const { stdout, stderr } = await runGit(['tag', name, sha], this.rootPath)
    return {
      message: (stdout + stderr).trim() || `Created tag ${name} at ${sha.slice(0, 8)}`,
    }
  }

  async getReflog(ref = 'HEAD', maxCount = 300): Promise<ReflogResponse> {
    const [entries, refs] = await Promise.all([
      parseReflog(this.rootPath, ref, maxCount),
      this.getRefs(),
    ])

    const shaToRefs = new Map<string, string[]>()
    for (const refSummary of refs) {
      const sha = refSummary.peeledSha ?? refSummary.targetSha
      const existing = shaToRefs.get(sha)
      if (existing) {
        existing.push(refSummary.shortName)
      } else {
        shaToRefs.set(sha, [refSummary.shortName])
      }
    }

    return {
      refName: ref,
      entries: entries.map((entry) => ({
        ...entry,
        refNames: shaToRefs.get(entry.sha) ?? [],
      })),
    }
  }

  async deleteBranch(ref: string, force = false): Promise<void> {
    await runGit(['branch', force ? '-D' : '-d', ref], this.rootPath)
    this.forcePushEligibleBranches.delete(ref)
  }

  async deleteTag(name: string): Promise<void> {
    await runGit(['tag', '--delete', name], this.rootPath)
  }

  async deleteRemoteBranch(ref: string): Promise<void> {
    // ref is like "origin/feature" → push --delete origin feature
    const parts = ref.split('/')
    const remote = parts[0]
    const branch = parts.slice(1).join('/')
    await runGit(['push', '--delete', remote, branch], this.rootPath)
  }

  streamTopology(
    args: string[],
    onCommit: (entry: RevListEntry) => void,
    signal?: AbortSignal,
  ): Promise<number> {
    return streamRevList(args, this.rootPath, onCommit, signal)
  }

  streamTopologyWithMeta(
    args: string[],
    onCommit: (entry: RevListEntryWithMeta) => void,
    signal?: AbortSignal,
  ): Promise<number> {
    return streamRevListWithMeta(args, this.rootPath, onCommit, signal)
  }

  /**
   * Read history with changed-line counts, diffing only commits not seen before.
   * A commit's diff against its parents never changes, so counts are kept for
   * the whole session. Not for path-limited or first-parent history, where the
   * counts depend on the query as well as the commit.
   */
  async readHistory(args: string[], signal?: AbortSignal): Promise<RevListEntryWithMeta[]> {
    const entries: RevListEntryWithMeta[] = []
    await streamRevListWithMeta(args, this.rootPath, (entry) => entries.push(entry), signal, { lineStats: false })

    // Deepening a shallow clone gives its boundary commits their parents back,
    // which changes their diff but not their SHA.
    const key = (entry: RevListEntry) => `${entry.sha}:${entry.parentShas.length}`
    const missing = entries.filter((entry) => !this.lineStats.has(key(entry))).map((entry) => entry.sha)
    if (missing.length > 0) {
      try {
        await streamCommitLineStats(missing, this.rootPath, (entry) => {
          this.lineStats.set(key(entry), { additions: entry.additions, deletions: entry.deletions })
        }, signal)
      } catch (err) {
        if (signal?.aborted) throw err
        // The graph is still useful without its size gauges; the next read retries.
        console.error('Could not count changed lines:', err)
      }
    }

    for (const entry of entries) {
      const stats = this.lineStats.get(key(entry))
      if (!stats) continue
      entry.additions = stats.additions
      entry.deletions = stats.deletions
      entry.locChanged = stats.additions + stats.deletions
    }
    return entries
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.catFile.close()
    this.ziggit?.close()
  }
}
