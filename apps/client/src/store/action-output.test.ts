import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { appendActionOutput } from '../action-output'
import * as api from '../api'
import { useAppStore } from '../store'

const initialState = useAppStore.getState()
const anchor = { view: 'history' as const, x: 82, y: 210, width: 352 }
const spies: Array<{ mockRestore(): void }> = []
let release: () => void
let reject: (error: Error) => void
let checkout: ReturnType<typeof spyOn<typeof api, 'checkout'>>
let queryHistory: ReturnType<typeof spyOn<typeof api, 'queryHistory'>>

beforeEach(() => {
  useAppStore.setState({ ...initialState, repoId: 'test', repoPath: '/test', normalizeAcrossWorktrees: false })
  checkout = spyOn(api, 'checkout').mockImplementation((_id, target, progress) => {
    progress({ type: 'command', args: ['checkout', target] })
    progress({ type: 'output', stream: 'stderr', text: 'Checking files…\r' })
    return new Promise((resolve, fail) => { release = resolve; reject = fail })
  })
  queryHistory = spyOn(api, 'queryHistory').mockResolvedValue({ rows: [], edges: [] })
  spies.push(checkout, queryHistory,
    spyOn(api, 'getRefs').mockResolvedValue([]),
    spyOn(api, 'getRemotes').mockResolvedValue([]),
    spyOn(api, 'getWorktreeChanges').mockResolvedValue({ headSha: 'abc', staged: [], unstaged: [] }),
    spyOn(api, 'getWorktrees').mockResolvedValue([]),
    spyOn(api, 'getStashes').mockResolvedValue([]),
  )
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  useAppStore.setState(initialState, true)
})

test('a long transcript keeps its command and latest output as it scrolls past the size limit', () => {
  const command = appendActionOutput('', { type: 'command', args: ['push', '--progress', 'origin', 'main'] })
  const first = appendActionOutput(command, { type: 'output', stream: 'stderr', text: 'transferring\r'.repeat(8000) })
  const last = appendActionOutput(first, { type: 'output', stream: 'stderr', text: 'Transfer complete\n' })
  expect(last.startsWith(command)).toBe(true)
  expect(last.endsWith('Transfer complete\n')).toBe(true)
  expect(last.match(/output omitted/g)).toHaveLength(1)
  expect(last.length).toBeLessThanOrEqual(64 * 1024)
})

test('keeps the live transcript at the initiating button after selection clears and checkout completes', async () => {
  const run = useAppStore.getState().checkoutSha('abc', { refName: "dev's", anchor })
  useAppStore.getState().clearGraphRefSelection()
  const output = useAppStore.getState().actionOutput
  expect(output).toMatchObject({ target: "dev's", anchor, status: 'running' })
  expect(output?.text).toBe("$ git checkout 'dev'\\''s'\nChecking files…\r")
  await expect(useAppStore.getState().checkoutSha('second')).rejects.toThrow('running')
  expect(checkout).toHaveBeenCalledTimes(1)
  release()
  await run
  expect(useAppStore.getState().actionOutput).toMatchObject({ anchor, text: output?.text, status: 'succeeded' })
  useAppStore.getState().dismissActionOutput()
  expect(useAppStore.getState().actionOutput).toBeNull()
})

test('a failed graph refresh releases checkout and preserves the successful Git result', async () => {
  queryHistory.mockRejectedValueOnce(new Error('history unavailable'))
  const run = useAppStore.getState().checkoutSha('abc', { anchor })
  release()
  await expect(run).rejects.toThrow('history unavailable')
  expect(useAppStore.getState()).toMatchObject({
    pendingMutation: false, pendingCheckout: false,
    actionOutput: { status: 'refresh-failed', text: expect.stringContaining('history unavailable') },
  })
  const next = useAppStore.getState().checkoutSha('abc', { anchor })
  reject(new Error('stash conflict'))
  await expect(next).rejects.toThrow('stash conflict')
  expect(useAppStore.getState().actionOutput).toMatchObject({ status: 'failed', text: expect.stringContaining('stash conflict') })
  expect(checkout).toHaveBeenCalledTimes(2)
})

test('late checkout events cannot overwrite a different repository', async () => {
  const run = useAppStore.getState().checkoutSha('abc', { anchor })
  useAppStore.setState({ repoId: 'other', pendingCheckout: false, actionOutput: null })
  checkout.mock.calls[0]![2]({ type: 'output', stream: 'stdout', text: 'old repository' })
  release()
  await run
  expect(useAppStore.getState().actionOutput).toBeNull()
  expect(api.getRefs).not.toHaveBeenCalled()
})

test('a lost result reopens the repository without replaying the checkout', async () => {
  const reopen = spyOn(api, 'openRepo').mockResolvedValue({
    repoId: 'reopened', rootPath: '/test', currentWorktreePath: '/test',
    githubUrl: null, totalCommitCount: 1, head: { kind: 'detached', sha: 'abc' },
  })
  spies.push(reopen)
  const run = useAppStore.getState().checkoutSha('abc', { anchor })
  reject(new api.GitResultUnknownError('The connection closed.'))
  await expect(run).rejects.toThrow('connection closed')
  expect(checkout).toHaveBeenCalledTimes(1)
  expect(api.getRefs).toHaveBeenCalledWith('reopened')
  expect(useAppStore.getState()).toMatchObject({
    pendingMutation: false, actionOutput: { anchor, status: 'unconfirmed' },
  })
})

test('a node push reports live transfer output and keeps its original graph anchor through refresh', async () => {
  const request = Promise.withResolvers<{ ok: boolean; message: string }>()
  const push = spyOn(api, 'refAction').mockImplementation((_id, _action, _ref, _sha, _force, _remote, progress) => {
    progress?.({ type: 'command', args: ['push', '--progress', 'backup', 'topic'] })
    progress?.({ type: 'output', stream: 'stderr', text: 'Writing objects: 50%\r' })
    return request.promise
  })
  spies.push(push)
  const watch = mock(() => {})
  useAppStore.setState({ selectedRemoteName: 'backup', watchCommitCIStatus: watch })
  const run = useAppStore.getState().performRefAction('push', 'topic', 'abc', false, anchor)
  const output = useAppStore.getState().actionOutput
  expect(output).toMatchObject({
    label: 'Push', target: 'topic', anchor, status: 'running',
    text: '$ git push --progress backup topic\nWriting objects: 50%\r',
  })
  expect(push.mock.calls[0]?.[5]).toBe('backup')
  useAppStore.getState().clearGraphRefSelection()
  await expect(useAppStore.getState().performRebaseRef('topic', anchor)).rejects.toThrow('running')
  request.resolve({ ok: true, message: '' })
  await run
  expect(useAppStore.getState().actionOutput).toMatchObject({ anchor, text: output?.text, status: 'succeeded' })
  expect(useAppStore.getState().pendingMutation).toBe(false)
  expect(watch).toHaveBeenCalledWith('abc')
})

test('closing a running node transcript leaves its operation running and the bubble dismissed', async () => {
  const request = Promise.withResolvers<Awaited<ReturnType<typeof api.refAction>>>()
  const remove = spyOn(api, 'refAction').mockReturnValue(request.promise)
  spies.push(remove)
  const run = useAppStore.getState().performRefAction('delete', 'topic', 'abc', false, anchor)
  useAppStore.getState().dismissActionOutput()
  expect(useAppStore.getState().pendingMutation).toBe(true)
  remove.mock.calls[0]![6]?.({ type: 'output', stream: 'stdout', text: 'after dismissal' })
  request.resolve({ ok: true, message: 'Deleted branch topic' })
  await run
  expect(useAppStore.getState().actionOutput).toBeNull()
})

test('a toolbar fetch runs without opening a graph terminal or subscribing to Git output', async () => {
  const fetch = spyOn(api, 'refAction').mockResolvedValue({ ok: true, message: 'Fetched' })
  spies.push(fetch)
  await useAppStore.getState().performRefAction('fetch', '', '')
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch.mock.calls[0]![6]).toBeUndefined()
  expect(useAppStore.getState().actionOutput).toBeNull()
})

test('a failed refresh preserves the successful rewrite and releases the mutation lock', async () => {
  const rebase = spyOn(api, 'rebaseRef').mockResolvedValue({ ok: true, message: '', headSha: 'abc' })
  spies.push(rebase)
  useAppStore.setState({ reloadFromServer: async () => true })
  queryHistory.mockRejectedValueOnce(new Error('history unavailable'))
  await expect(useAppStore.getState().performRebaseRef('topic', anchor)).rejects.toThrow('history unavailable')
  expect(useAppStore.getState()).toMatchObject({
    pendingMutation: false, actionOutput: { anchor, status: 'refresh-failed', text: expect.stringContaining('history unavailable') },
  })
})

test('a disconnected push is never replayed and late callbacks cannot overwrite a new action', async () => {
  const push = spyOn(api, 'refAction').mockRejectedValue(new api.GitResultUnknownError('The connection closed.'))
  spies.push(push)
  useAppStore.setState({ reloadFromServer: async () => true })
  await expect(useAppStore.getState().performRefAction('push', 'topic', 'abc', false, anchor)).rejects.toThrow('closed')
  expect(push).toHaveBeenCalledTimes(1)
  expect(useAppStore.getState().actionOutput).toMatchObject({ anchor, status: 'unconfirmed' })
  const request = Promise.withResolvers<Awaited<ReturnType<typeof api.rebaseRef>>>()
  const rebase = spyOn(api, 'rebaseRef').mockReturnValue(request.promise)
  spies.push(rebase)
  const run = useAppStore.getState().performRebaseRef('topic', { ...anchor, y: 440 })
  push.mock.calls[0]![6]?.({ type: 'output', stream: 'stderr', text: 'old output' })
  expect(useAppStore.getState().actionOutput?.text).toBe('')
  useAppStore.setState({ repoId: 'other', pendingMutation: false, actionOutput: null, worktreeChanges: null })
  request.resolve({ ok: true, message: '', headSha: 'old' })
  await run
  expect(useAppStore.getState()).toMatchObject({ actionOutput: null, worktreeChanges: null })
})
