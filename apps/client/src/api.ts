import { createORPCClient, ORPCError } from '@orpc/client'
import { RPCLink } from '@orpc/client/websocket'
import type { contract, ContractRouterClient } from '@ingit/rpc-contract'
import type {
  GitCommandEvent,
  GitActionFailure,
  ExpectedWorktree,
  WorktreeCleanupRemoval,
  HistoryQuery,
  InProgressOperationKind,
  PackageManagerInstallEvent,
  RefActionKind,
  StageActionKind,
  StashActionResponse,
  StashSummary,
  WorktreeDiffArea,
  AgentName,
} from '@ingit/rpc-contract'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let client: any = null
let ws: WebSocket | null = null

function getWsUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${location.host}/rpc`
}

function ensureClient() {
  if (client && ws && ws.readyState <= WebSocket.OPEN) return client

  const socket = new WebSocket(getWsUrl())
  socket.addEventListener('close', () => {
    // Drop the cached client so the next call reconnects instead of
    // sending into a dead socket.
    if (ws === socket) {
      ws = null
      client = null
    }
  })
  ws = socket
  const link = new RPCLink({ websocket: socket })
  client = createORPCClient(link)
  return client
}

// oRPC rejects in-flight calls with an AsyncIdQueue error when the
// underlying WebSocket closes (e.g. the dev server restarted mid-call).
export function isConnectionLostError(err: unknown): boolean {
  return err instanceof Error
    && /AsyncIdQueue|closed or aborted|WebSocket/i.test(err.message)
}

export function openRepo(req: { path: string }) {
  return (ensureClient() as ContractRouterClient<typeof contract>).openRepo(req)
}

export function getAppSettings() {
  return (ensureClient() as ContractRouterClient<typeof contract>).getAppSettings({})
}

export function setAutoUpdate(autoUpdate: boolean) {
  return (ensureClient() as ContractRouterClient<typeof contract>).setAutoUpdate({ autoUpdate })
}

export function setCommitMessageAgent(commitMessageAgent: AgentName) {
  return (ensureClient() as ContractRouterClient<typeof contract>).setCommitMessageAgent({ commitMessageAgent })
}

export function getInstalledCommitMessageAgents() {
  return (ensureClient() as ContractRouterClient<typeof contract>).getInstalledCommitMessageAgents({})
}

export async function openTerminal(repoId: string): Promise<void> {
  const result = await ensureClient().openTerminal({ repoId })
  if (!result.ok) throw new Error(result.error ?? 'Could not open a terminal')
}

export function getRecentRepos() {
  return ensureClient().getRecentRepos({})
}

export function discoverRepos(folder?: string) {
  return ensureClient().discoverRepos({ folder })
}

export function listDirectory(folder?: string) {
  return ensureClient().listDirectory({ folder })
}

export function getRefs(repoId: string) {
  return ensureClient().getRefs({ repoId })
}

export function getRepositoryVersion(repoId: string, hideAgentCheckpoints: boolean): Promise<string> {
  return ensureClient().getRepositoryVersion({ repoId, hideAgentCheckpoints })
}

export function getRemotes(repoId: string) {
  return ensureClient().getRemotes({ repoId })
}

export function getDefaultRemote(repoId: string) {
  return ensureClient().getDefaultRemote({ repoId })
}

export function setDefaultRemote(repoId: string, name: string) {
  return ensureClient().setDefaultRemote({ repoId, name })
}

export function getGithubForkSuggestion(repoId: string) {
  return ensureClient().getGithubForkSuggestion({ repoId })
}

export function addRemote(repoId: string, name: string, url: string) {
  return ensureClient().addRemote({ repoId, name, url })
}

export function removeRemote(repoId: string, name: string) {
  return ensureClient().removeRemote({ repoId, name })
}

export function getWorktrees(repoId: string) {
  return ensureClient().getWorktrees({ repoId })
}

export function getWorktreeCleanupCandidates(repoId: string, signal: AbortSignal) {
  return (ensureClient() as ContractRouterClient<typeof contract>).getWorktreeCleanupCandidates({ repoId }, { signal })
}

export function estimateWorktreeCleanup(repoId: string, paths: string[], signal: AbortSignal) {
  return (ensureClient() as ContractRouterClient<typeof contract>).estimateWorktreeCleanup({ repoId, paths }, { signal })
}

export function removeWorktree(
  repoId: string,
  path: string,
  moveCurrentBranchToMain = false,
  expectedWorktree?: ExpectedWorktree,
  cleanup: WorktreeCleanupRemoval = {},
) {
  return (ensureClient() as ContractRouterClient<typeof contract>).removeWorktree({
    repoId, path, moveCurrentBranchToMain, expectedWorktree, ...cleanup,
  })
}

export function getStatus(repoId: string) {
  return ensureClient().getStatus({ repoId })
}

export function getWorktreeChanges(repoId: string) {
  return (ensureClient() as ContractRouterClient<typeof contract>).getWorktreeChanges({ repoId })
}

export function getWorktreeGraphStates(repoId: string) {
  return ensureClient().getWorktreeGraphStates({ repoId })
}

export function getStashes(repoId: string): Promise<StashSummary[]> {
  return ensureClient().getStashes({ repoId })
}

export function getStashDiff(repoId: string, stashSha: string) {
  return (ensureClient() as ContractRouterClient<typeof contract>).getStashDiff({ repoId, stashSha })
}

export function getStashFileDiff(repoId: string, stashSha: string, path: string, oldPath?: string) {
  return (ensureClient() as ContractRouterClient<typeof contract>).getStashFileDiff({ repoId, stashSha, path, oldPath })
}

export function createStash(repoId: string, message?: string): Promise<StashActionResponse> {
  return ensureClient().stashAction({ repoId, action: 'create', message })
}

export function applyStash(repoId: string, stashSha: string): Promise<StashActionResponse> {
  return ensureClient().stashAction({ repoId, action: 'apply', stashSha })
}

export function dropStash(repoId: string, stashSha: string): Promise<StashActionResponse> {
  return ensureClient().stashAction({ repoId, action: 'drop', stashSha })
}

export function stageAction(repoId: string, action: StageActionKind, paths: string[]) {
  return ensureClient().stageAction({ repoId, action, paths })
}

export function installAndResolveLockfile(
  repoId: string,
  path: string,
  fileName: string,
  command: string,
): Promise<AsyncIterator<PackageManagerInstallEvent>> {
  return ensureClient().installAndResolveLockfile({ repoId, path, fileName, command })
}

export function getWorktreeFileDiff(repoId: string, path: string, area: WorktreeDiffArea, oldPath?: string) {
  return (ensureClient() as ContractRouterClient<typeof contract>).getWorktreeFileDiff({ repoId, path, area, oldPath })
}

export function commitStaged(repoId: string, message: string, noVerify: boolean, amend: boolean) {
  return ensureClient().commit({ repoId, message, noVerify, amend })
}

export function generateCommitMessage(repoId: string) {
  return (ensureClient() as ContractRouterClient<typeof contract>).generateCommitMessage({ repoId })
}

export function queryHistory(_repoId: string, query: HistoryQuery) {
  return ensureClient().queryHistory(query)
}

export function getCommitDetail(repoId: string, sha: string) {
  return ensureClient().getCommitDetail({ repoId, sha })
}

export function getCommitAuthor(repoId: string, sha: string) {
  return ensureClient().getCommitAuthor({ repoId, sha })
}

export function getCommitDiff(repoId: string, sha: string) {
  return (ensureClient() as ContractRouterClient<typeof contract>).getCommitDiff({ repoId, sha })
}

export function getCommitFileDiff(repoId: string, sha: string, path: string, oldPath?: string) {
  return (ensureClient() as ContractRouterClient<typeof contract>).getCommitFileDiff({ repoId, sha, path, oldPath })
}

export function getCommitPRs(repoId: string, sha: string) {
  return ensureClient().getCommitPRs({ repoId, sha })
}

export function getCommitCIStatus(repoId: string, sha: string) {
  return ensureClient().getCommitCIStatus({ repoId, sha })
}

export function getCommitCIStatuses(repoId: string, shas: string[]) {
  return ensureClient().getCommitCIStatuses({ repoId, shas })
}

export function commitAction(
  repoId: string,
  action: 'cherry-pick' | 'revert' | 'uncommit' | 'squash',
  sha: string,
  message?: string,
  onProgress?: GitProgress,
) {
  const input = { repoId, action, sha, message }
  if (!onProgress) return (ensureClient() as Rpc).commitAction(input)
  return runGitAction((rpc, options) => rpc.commitAction(input, options), onProgress)
}

export function getMergePreview(repoId: string, refName: string) {
  return ensureClient().getMergePreview({ repoId, refName })
}

export function mergeRef(repoId: string, refName: string, onProgress?: GitProgress) {
  const input = { repoId, refName }
  if (!onProgress) return (ensureClient() as Rpc).mergeRef(input)
  return runGitAction((rpc, options) => rpc.mergeRef(input, options), onProgress)
}

export function rebaseRef(repoId: string, refName: string, onProgress?: GitProgress) {
  const input = { repoId, refName }
  if (!onProgress) return (ensureClient() as Rpc).rebaseRef(input)
  return runGitAction((rpc, options) => rpc.rebaseRef(input, options), onProgress)
}

export function abortOperation(repoId: string, operation: InProgressOperationKind) {
  return ensureClient().abortOperation({ repoId, operation })
}

export function continueOperation(repoId: string, operation: InProgressOperationKind) {
  return ensureClient().continueOperation({ repoId, operation })
}

export type GitProgress = (event: GitCommandEvent) => void
export class GitResultUnknownError extends Error {}

type Rpc = ContractRouterClient<typeof contract>
type GitStream<Complete> = AsyncIterable<GitCommandEvent | GitActionFailure | Complete>

// Watch inactivity rather than total duration. A silent fetch or commit hook
// gets its full server-side timeout, even if other commands ran before it.
async function readGitEvents<Complete extends { type: 'complete' }>(
  open: (rpc: Rpc, options: { signal: AbortSignal }) => Promise<GitStream<Complete>>,
  onProgress: GitProgress,
  idleMs = 130_000,
): Promise<Complete> {
  const controller = new AbortController()
  const idleTimeout = () => setTimeout(() => controller.abort(), idleMs)
  let timer = idleTimeout()
  try {
    const events = await open(ensureClient(), { signal: controller.signal })
    for await (const event of events) {
      if (event.type === 'complete') return event
      if (event.type === 'failure') {
        throw new ORPCError(event.code ?? 'CONFLICT', { message: event.message, data: event.data })
      }
      clearTimeout(timer)
      timer = idleTimeout()
      onProgress(event)
    }
    throw new GitResultUnknownError('The output stream ended before Git reported a result.')
  } catch (error) {
    if (controller.signal.aborted) throw new GitResultUnknownError('Timed out waiting for Git to report the result.')
    if (!(error instanceof ORPCError) && isConnectionLostError(error)) {
      throw new GitResultUnknownError('The connection closed before Git reported a result.')
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function runGitAction<Result>(
  open: (rpc: Rpc['graphAction'], options: { signal: AbortSignal }) => Promise<GitStream<{ type: 'complete'; result: Result }>>,
  onProgress: GitProgress,
): Promise<Result> {
  const event = await readGitEvents((rpc, options) => open(rpc.graphAction, options), onProgress)
  return event.result
}

export async function checkout(repoId: string, ref: string, onProgress: GitProgress): Promise<void> {
  const event = await readGitEvents((rpc, options) => rpc.checkout({ repoId, ref }, options), onProgress, 40_000)
  if (event.error !== undefined) throw new Error(event.error)
}

export function refAction(
  repoId: string,
  action: RefActionKind,
  refName: string,
  sha: string,
  force?: boolean,
  remote?: string,
  onProgress?: GitProgress,
) {
  const input = { repoId, action, refName, sha, force, remote }
  if (!onProgress) return (ensureClient() as Rpc).refAction(input)
  return runGitAction((rpc, options) => rpc.refAction(input, options), onProgress)
}

export function getReflog(repoId: string, ref?: string, maxCount?: number) {
  return ensureClient().getReflog({ repoId, ref, maxCount })
}

export function listAgentSessions() {
  return (ensureClient() as ContractRouterClient<typeof contract>).listAgentSessions({})
}

export function focusAgentSession(pid: number, cwd?: string) {
  return ensureClient().focusAgentSession({ pid, cwd })
}

export function installWindowCalls() {
  return ensureClient().installWindowCalls({})
}

export function setRemoteUrl(repoId: string, name: string, expectedUrl: string, url: string) {
  return ensureClient().setRemoteUrl({ repoId, name, expectedUrl, url })
}
