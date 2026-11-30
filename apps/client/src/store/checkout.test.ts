import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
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
    spyOn(api, 'getWorktreeChanges').mockResolvedValue({ headSha: 'abc', staged: [], unstaged: [] }),
    spyOn(api, 'getWorktrees').mockResolvedValue([]),
    spyOn(api, 'getStashes').mockResolvedValue([]),
  )
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  useAppStore.setState(initialState, true)
})

test('keeps the live transcript at the initiating button after selection clears and checkout completes', async () => {
  const run = useAppStore.getState().checkoutSha('abc', { refName: "dev's", anchor })
  useAppStore.getState().clearGraphRefSelection()
  const output = useAppStore.getState().checkoutOutput
  expect(output).toMatchObject({ target: "dev's", anchor, status: 'running' })
  expect(output?.text).toBe("$ git checkout 'dev'\\''s'\nChecking files…\r")
  await expect(useAppStore.getState().checkoutSha('second')).rejects.toThrow('running')
  expect(checkout).toHaveBeenCalledTimes(1)
  release()
  await run
  expect(useAppStore.getState().checkoutOutput).toMatchObject({ anchor, text: output?.text, status: 'succeeded' })
  useAppStore.getState().dismissCheckoutOutput()
  expect(useAppStore.getState().checkoutOutput).toBeNull()
})

test('a failed graph refresh releases checkout and preserves the successful Git result', async () => {
  queryHistory.mockRejectedValueOnce(new Error('history unavailable'))
  const run = useAppStore.getState().checkoutSha('abc', { anchor })
  release()
  await expect(run).rejects.toThrow('history unavailable')
  expect(useAppStore.getState()).toMatchObject({
    pendingMutation: false, pendingCheckout: false,
    checkoutOutput: { status: 'refresh-failed', text: expect.stringContaining('history unavailable') },
  })
  const next = useAppStore.getState().checkoutSha('abc', { anchor })
  reject(new Error('stash conflict'))
  await expect(next).rejects.toThrow('stash conflict')
  expect(useAppStore.getState().checkoutOutput).toMatchObject({ status: 'failed', text: expect.stringContaining('stash conflict') })
  expect(checkout).toHaveBeenCalledTimes(2)
})

test('late checkout events cannot overwrite a different repository', async () => {
  const run = useAppStore.getState().checkoutSha('abc', { anchor })
  useAppStore.setState({ repoId: 'other', pendingCheckout: false, checkoutOutput: null })
  checkout.mock.calls[0]![2]({ type: 'output', stream: 'stdout', text: 'old repository' })
  release()
  await run
  expect(useAppStore.getState().checkoutOutput).toBeNull()
  expect(api.getRefs).not.toHaveBeenCalled()
})

test('a lost result reopens the repository without replaying the checkout', async () => {
  const reopen = spyOn(api, 'openRepo').mockResolvedValue({
    repoId: 'reopened', rootPath: '/test', currentWorktreePath: '/test',
    githubUrl: null, totalCommitCount: 1, head: { kind: 'detached', sha: 'abc' },
  })
  spies.push(reopen)
  const run = useAppStore.getState().checkoutSha('abc', { anchor })
  reject(new api.CheckoutResultUnknownError('The connection closed.'))
  await expect(run).rejects.toThrow('connection closed')
  expect(checkout).toHaveBeenCalledTimes(1)
  expect(api.getRefs).toHaveBeenCalledWith('reopened')
  expect(useAppStore.getState()).toMatchObject({
    pendingMutation: false, checkoutOutput: { anchor, status: 'unconfirmed' },
  })
})
