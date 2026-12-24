import { call, implement, ORPCError, streamToEventIterator } from '@orpc/server'
import {
  GitCommandError,
  withGitProgress,
  isNonFastForwardPushRejection,
} from '@ingit/git-core'
import { contract, type CheckoutEvent, type GitActionFailure, type GitCommandEvent } from '@ingit/rpc-contract'
import { SessionManager } from './session-manager.js'
import { handleHistoryQuery } from './history-handler.js'
import { getMergePreview } from './merge-handler.js'
import { fetchCommitCIStatus, extractOwnerRepoFromGithubUrl, resolveGithubToken } from './ci-status-handler.js'
import { fetchGithubCommitAuthor } from './github-author-handler.js'
import { fetchGithubForkSuggestion } from './github-fork-handler.js'
import { discoverRepos, listDirectory } from './discover-repos.js'
import { listAgentSessions, focusAgentSession, installWindowCalls } from './agent-sessions.js'
import { openDefaultTerminal } from './open-terminal.js'
import { installAndResolveLockfile } from './lockfile-install.js'
import { getRepositoryVersion } from './repository-version.js'
import { generateCommitMessage, getInstalledCommitMessageAgents } from './commit-message.js'
import { getAppSettings, setAutoUpdate, setCommitMessageAgent } from './app-settings.js'

const sessionManager = new SessionManager()

export { sessionManager }

const os = implement(contract)

function getSession(repoId: string) {
  const session = sessionManager.getSession(repoId)
  if (!session) throw new ORPCError('NOT_FOUND', { message: `No session found for repoId: ${repoId}` })
  return session
}

/**
 * Re-throw a git mutation failure as a typed oRPC error. Plain Errors are
 * masked as "Internal server error" over oRPC, which hides the actual git
 * output (conflict details, hints) from the client.
 */
function rethrowWithDetail(err: unknown): never {
  if (err instanceof ORPCError) throw err
  if (err instanceof Error) {
    throw new ORPCError('CONFLICT', { message: err.message })
  }
  throw err
}

const procedures = {
  getAppSettings: os.getAppSettings.handler(() => getAppSettings().catch(rethrowWithDetail)),
  setAutoUpdate: os.setAutoUpdate.handler(({ input }) => setAutoUpdate(input.autoUpdate).catch(rethrowWithDetail)),
  setCommitMessageAgent: os.setCommitMessageAgent.handler(({ input }) => setCommitMessageAgent(input.commitMessageAgent).catch(rethrowWithDetail)),
  getInstalledCommitMessageAgents: os.getInstalledCommitMessageAgents.handler(() => getInstalledCommitMessageAgents()),

  openRepo: os.openRepo.handler(async ({ input }) => {
    return sessionManager.openRepo(input.path)
  }),

  openTerminal: os.openTerminal.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    try {
      await openDefaultTerminal(session.rootPath)
      return { ok: true }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Could not open a terminal',
      }
    }
  }),

  getRecentRepos: os.getRecentRepos.handler(async () => {
    return sessionManager.getRecentRepos()
  }),

  discoverRepos: os.discoverRepos.handler(async ({ input }) => {
    return discoverRepos(input.folder)
  }),

  listDirectory: os.listDirectory.handler(async ({ input }) => {
    return listDirectory(input.folder)
  }),

  getRefs: os.getRefs.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return session.getRefs()
  }),

  getRepositoryVersion: os.getRepositoryVersion.handler(({ input }) => {
    return getRepositoryVersion(getSession(input.repoId), input.hideAgentCheckpoints)
  }),

  getRemotes: os.getRemotes.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return session.getRemotes()
  }),

  getDefaultRemote: os.getDefaultRemote.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return session.getDefaultRemote()
  }),

  setDefaultRemote: os.setDefaultRemote.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    await session.setDefaultRemote(input.name).catch(rethrowWithDetail)
    return { ok: true, name: input.name }
  }),

  getGithubForkSuggestion: os.getGithubForkSuggestion.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    if (!session.githubUrl) return null

    const ownerRepo = extractOwnerRepoFromGithubUrl(session.githubUrl)
    if (!ownerRepo) return null
    return fetchGithubForkSuggestion(ownerRepo, await session.getRemotes())
  }),

  addRemote: os.addRemote.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    const remotes = await session.addRemote(input.name, input.url).catch(rethrowWithDetail)
    return { ok: true, remotes }
  }),

  setRemoteUrl: os.setRemoteUrl.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    const remotes = await session.setRemoteUrl(input.name, input.expectedUrl, input.url).catch(rethrowWithDetail)
    return { ok: true, remotes }
  }),

  removeRemote: os.removeRemote.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    const remotes = await session.removeRemote(input.name).catch(rethrowWithDetail)
    return { ok: true, remotes }
  }),

  getWorktrees: os.getWorktrees.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return session.getWorktrees()
  }),

  getWorktreeCleanupCandidates: os.getWorktreeCleanupCandidates.handler(({ input, signal }) =>
    getSession(input.repoId).getWorktreeCleanupCandidates(signal).catch(rethrowWithDetail)),

  estimateWorktreeCleanup: os.estimateWorktreeCleanup.handler(({ input, signal }) =>
    getSession(input.repoId).estimateWorktreeCleanup(input.paths, signal).catch(rethrowWithDetail)),

  removeWorktree: os.removeWorktree.handler(async ({ input }) => {
    const result = await sessionManager.removeWorktree(
      input.repoId,
      input.path,
      input.moveCurrentBranchToMain,
      input.expectedWorktree,
      { allowUncommittedChanges: input.allowUncommittedChanges, moveToTrash: input.moveToTrash },
    ).catch(rethrowWithDetail)
    return { ok: true, ...result }
  }),

  getStatus: os.getStatus.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return session.getStatus()
  }),

  getWorktreeChanges: os.getWorktreeChanges.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return session.getWorktreeChanges()
  }),

  getWorktreeGraphStates: os.getWorktreeGraphStates.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return session.getWorktreeGraphStates()
  }),

  getStashes: os.getStashes.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return session.getStashes()
  }),

  getStashDiff: os.getStashDiff.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    const diff = await session.getStashDiff(input.stashSha)
    return { sha: input.stashSha, ...diff }
  }),

  getStashFileDiff: os.getStashFileDiff.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return session.getStashFileDiff(input.stashSha, input.path, input.oldPath)
  }),

  stashAction: os.stashAction.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    const operation = input.action === 'create'
      ? session.stash(input.message)
      : input.action === 'apply'
        ? session.applyStash(input.stashSha)
        : session.dropStash(input.stashSha)
    const result = await operation.catch(rethrowWithDetail)
    return { ok: true, ...result }
  }),

  stageAction: os.stageAction.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    switch (input.action) {
      case 'stage':
        return session.stageFiles(input.paths)
      case 'unstage':
        return session.unstageFiles(input.paths)
      case 'stage-all':
        return session.stageAll()
      case 'unstage-all':
        return session.unstageAll()
      case 'discard':
        return session.discardFiles(input.paths)
      case 'discard-all':
        return session.discardAll()
    }
  }),

  installAndResolveLockfile: os.installAndResolveLockfile.handler(({ input }) => {
    const session = getSession(input.repoId)
    return installAndResolveLockfile(session, input.path, input.fileName, input.command)
  }),

  getWorktreeFileDiff: os.getWorktreeFileDiff.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return session.getWorktreeFileDiff(input.path, input.area, input.oldPath)
  }),

  generateCommitMessage: os.generateCommitMessage.handler(async ({ input }) => {
    const settings = await getAppSettings().catch(rethrowWithDetail)
    return generateCommitMessage(getSession(input.repoId), settings.commitMessageAgent).catch(rethrowWithDetail)
  }),

  commit: os.commit.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    try {
      const result = await session.commit(input.message, {
        noVerify: input.noVerify ?? false,
        amend: input.amend ?? false,
      })
      return { ok: true, ...result }
    } catch (err) {
      // Plain Errors are masked as "Internal server error" over oRPC; wrap so
      // the hook output / "nothing to commit" reason reaches the client.
      throw new ORPCError('BAD_REQUEST', {
        message: err instanceof Error ? err.message : 'Commit failed',
      })
    }
  }),

  queryHistory: os.queryHistory.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return handleHistoryQuery(session, input)
  }),

  getCommitDetail: os.getCommitDetail.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return session.getCommitDetail(input.sha)
  }),

  getCommitAuthor: os.getCommitAuthor.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    if (!session.githubUrl) return { avatarUrl: null }

    const ownerRepo = extractOwnerRepoFromGithubUrl(session.githubUrl)
    if (!ownerRepo) return { avatarUrl: null }
    return fetchGithubCommitAuthor(ownerRepo, input.sha)
  }),

  getCommitDiff: os.getCommitDiff.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    const diff = await session.getCommitDiff(input.sha)
    return { sha: input.sha, ...diff }
  }),

  getCommitFileDiff: os.getCommitFileDiff.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return session.getCommitFileDiff(input.sha, input.path, input.oldPath)
  }),

  getCommitPRs: os.getCommitPRs.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    if (!session.githubUrl) return []

    const ownerRepo = extractOwnerRepoFromGithubUrl(session.githubUrl)
    if (!ownerRepo) return []

    try {
      const token = await resolveGithubToken()
      const headers: Record<string, string> = {
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'ingit',
        'X-GitHub-Api-Version': '2022-11-28',
      }
      if (token) headers['Authorization'] = `Bearer ${token}`

      const res = await fetch(
        `https://api.github.com/repos/${ownerRepo}/commits/${input.sha}/pulls`,
        { headers, signal: AbortSignal.timeout(5_000) },
      )
      if (!res.ok) return []
      const data = await res.json() as Array<{
        number: number
        title: string
        html_url: string
        state: string
        merged_at: string | null
      }>
      return data.map(pr => ({
        number: pr.number,
        title: pr.title,
        url: pr.html_url,
        state: pr.state,
        mergedAt: pr.merged_at,
      }))
    } catch {
      return []
    }
  }),

  getCommitCIStatus: os.getCommitCIStatus.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    if (!session.githubUrl) return { state: 'none' as const, runs: [] }

    const ownerRepo = extractOwnerRepoFromGithubUrl(session.githubUrl)
    if (!ownerRepo) return { state: 'none' as const, runs: [] }

    return fetchCommitCIStatus(ownerRepo, input.sha)
  }),

  getCommitCIStatuses: os.getCommitCIStatuses.handler(async ({ input }) => {
    const session = getSession(input.repoId)

    const emptyResult = Object.fromEntries(
      input.shas.map((sha) => [sha, { state: 'none' as const, runs: [] }]),
    )
    if (!session.githubUrl) return emptyResult

    const ownerRepo = extractOwnerRepoFromGithubUrl(session.githubUrl)
    if (!ownerRepo) return emptyResult

    const entries = await Promise.all(
      input.shas.map(async (sha) => [sha, await fetchCommitCIStatus(ownerRepo, sha)] as const),
    )
    return Object.fromEntries(entries)
  }),

  commitAction: os.commitAction.handler(async ({ input }) => {
    const session = getSession(input.repoId)

    const result = await (input.action === 'cherry-pick'
      ? session.cherryPick(input.sha)
      : input.action === 'uncommit'
        ? session.uncommit(input.sha)
        : input.action === 'squash'
          ? session.squash(input.sha, input.message ?? '')
          : session.revert(input.sha)
    ).catch(rethrowWithDetail)

    return { ok: true, ...result }
  }),

  getMergePreview: os.getMergePreview.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return getMergePreview(session, input.refName)
  }),

  mergeRef: os.mergeRef.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    const result = await session.mergeRef(input.refName).catch(rethrowWithDetail)
    return { ok: true, ...result }
  }),

  rebaseRef: os.rebaseRef.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    const result = await session.rebaseRef(input.refName).catch(rethrowWithDetail)
    return { ok: true, ...result }
  }),

  abortOperation: os.abortOperation.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    const result = await session.abortOperation(input.operation).catch(rethrowWithDetail)
    return { ok: true, ...result }
  }),

  continueOperation: os.continueOperation.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    const result = await session.continueOperation(input.operation).catch(rethrowWithDetail)
    return { ok: true, ...result }
  }),

  checkout: os.checkout.handler(({ input }) => {
    const session = getSession(input.repoId)
    let listening = true
    return streamToEventIterator(new ReadableStream<CheckoutEvent>({
      async start(controller) {
        const emit = (event: CheckoutEvent) => {
          if (listening) controller.enqueue(event)
        }
        try {
          await session.checkout(input.ref, emit)
          emit({ type: 'complete' })
        } catch (error) {
          emit({ type: 'complete', error: error instanceof Error ? error.message : String(error) })
        } finally {
          if (listening) controller.close()
        }
      },
      cancel() {
        // A disconnected viewer must not interrupt Git while it restores a stash.
        listening = false
      },
    }))
  }),

  refAction: os.refAction.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    let message = ''
    switch (input.action) {
      case 'checkout':
        await session.checkout(input.refName).catch(rethrowWithDetail)
        break
      case 'push':
        try {
          message = await session.push(input.refName, input.remote, input.force ?? false)
        } catch (err) {
          if (
            err instanceof GitCommandError
            && isNonFastForwardPushRejection(`${err.stdout}\n${err.stderr}`)
          ) {
            // Surface as a typed error so the client can offer a force push.
            // Plain Errors are masked as "Internal server error" over oRPC;
            // ORPCError instances pass through with their message + data.
            throw new ORPCError('CONFLICT', {
              message: err.stderr.trim() || err.message,
              data: { reason: 'non-fast-forward' },
            })
          }
          if (err instanceof GitCommandError) {
            throw new ORPCError('BAD_REQUEST', { message: err.message })
          }
          rethrowWithDetail(err)
        }
        break
      case 'fetch':
        try {
          message = (await session.fetch(input.remote)).message
        } catch (err) {
          if (err instanceof GitCommandError) {
            throw new ORPCError('BAD_REQUEST', { message: err.message })
          }
          throw err
        }
        break
      case 'delete':
        if (input.refName.includes('/')) {
          await session.deleteRemoteBranch(input.refName)
        } else {
          await session.deleteBranch(input.refName)
        }
        break
      case 'delete-tag':
        await session.deleteTag(input.refName).catch(rethrowWithDetail)
        break
      case 'move': {
        const result = await session.moveRef(input.refName, input.sha)
        message = result.message
        break
      }
      case 'reset': {
        const result = await session.resetBranch(input.refName)
        message = result.message
        break
      }
      case 'create': {
        const result = await session.createBranch(input.refName, input.sha)
        message = result.message
        break
      }
      case 'create-tag': {
        const result = await session.createTag(input.refName, input.sha)
        message = result.message
        break
      }
    }
    return { ok: true, message }
  }),

  getReflog: os.getReflog.handler(async ({ input }) => {
    const session = getSession(input.repoId)
    return session.getReflog(input.ref ?? 'HEAD', input.maxCount ?? 300)
  }),

  listAgentSessions: os.listAgentSessions.handler(async () => {
    return listAgentSessions()
  }),

  focusAgentSession: os.focusAgentSession.handler(async ({ input }) => {
    const startedAt = performance.now()
    console.info(`[agent-focus] request pid=${input.pid} cwd=${input.cwd ?? '(process cwd)'}`)
    try {
      const result = await focusAgentSession(input.pid, input.cwd)
      const elapsedMs = Math.round(performance.now() - startedAt)
      console.info(
        `[agent-focus] result pid=${input.pid} ok=${result.ok} method=${result.method ?? 'none'} duration=${elapsedMs}ms${result.error ? ` error=${result.error}` : ''}`,
      )
      return result
    } catch (err) {
      const elapsedMs = Math.round(performance.now() - startedAt)
      console.error(`[agent-focus] unhandled failure pid=${input.pid} duration=${elapsedMs}ms`, err)
      throw err
    }
  }),

  installWindowCalls: os.installWindowCalls.handler(async () => {
    return installWindowCalls()
  }),
}

function streamGitAction<Result>(run: () => Promise<Result>) {
  type Event = GitCommandEvent | GitActionFailure | { type: 'complete'; result: Result }
  let listening = true
  return streamToEventIterator(new ReadableStream<Event>({
    async start(controller) {
      const emit = (event: Event) => {
        if (listening) controller.enqueue(event)
      }
      try {
        const result = await withGitProgress(emit, run)
        emit({ type: 'complete', result })
      } catch (error) {
        emit({
          type: 'failure',
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof ORPCError && { code: error.code, data: error.data }),
        })
      } finally {
        if (listening) controller.close()
      }
    },
    cancel() {
      // Closing a transcript must let the admitted Git operation finish.
      listening = false
    },
  }))
}

export const router = os.router({
  ...procedures,
  graphAction: {
    refAction: os.graphAction.refAction.handler(({ input }) =>
      streamGitAction(() => call(procedures.refAction, input))),
    commitAction: os.graphAction.commitAction.handler(({ input }) =>
      streamGitAction(() => call(procedures.commitAction, input))),
    mergeRef: os.graphAction.mergeRef.handler(({ input }) =>
      streamGitAction(() => call(procedures.mergeRef, input))),
    rebaseRef: os.graphAction.rebaseRef.handler(({ input }) =>
      streamGitAction(() => call(procedures.rebaseRef, input))),
  },
})

export type Router = typeof router
