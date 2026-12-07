import { afterEach, beforeEach, expect, test } from 'bun:test'
import { link, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { runGit } from './git-command.js'
import { RepoSession } from './repo-session.js'

let dir: string
let main: string
let repo: RepoSession

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'ingit-worktree-cleanup-')))
  main = join(dir, 'main')
  await runGit(['init', '--initial-branch=main', main], dir)
  await runGit(['config', 'user.name', 'Test'], main)
  await runGit(['config', 'user.email', 'test@example.com'], main)
  await Bun.write(join(main, '.gitignore'), 'cache/\n')
  await runGit(['add', '.gitignore'], main)
  await runGit(['commit', '-m', 'init'], main)
  repo = await RepoSession.open(main)
})

afterEach(async () => {
  repo?.close()
  await rm(dir, { recursive: true, force: true })
})

async function checkout(name: string, path = join(dir, name)) {
  await runGit(['worktree', 'add', '-b', name, path], main)
  return path
}

test('cleanup uses the checkout registration date, flags dirty worktrees and protects unavailable ones', async () => {
  const old = await checkout('old')
  const today = await checkout('today')
  const dirty = await checkout('dirty')
  const locked = await checkout('locked')
  const missing = await checkout('missing')
  await runGit(['config', 'status.showUntrackedFiles', 'no'], main)
  await Bun.write(join(dirty, 'untracked'), 'keep')
  await runGit(['worktree', 'lock', '--reason', 'travel', locked], main)
  await rm(missing, { recursive: true })
  const linkedAt = new Date('2020-01-01T00:00:00Z')
  await utimes(join(old, '.git'), linkedAt, linkedAt)

  const rows = await repo.getWorktreeCleanupCandidates()
  expect(rows.map((row) => row.path)).not.toContain(main)
  const rowAt = (path: string) => rows.find((row) => row.path === path)!
  expect(rowAt(old)).toMatchObject({ registeredAt: +linkedAt, dirty: false, blockedReason: null })
  expect(rowAt(today).headSha).toBe(rowAt(old).headSha)
  expect(rowAt(today).registeredAt).toBeGreaterThan(+linkedAt)
  expect(rowAt(dirty)).toMatchObject({ dirty: true, blockedReason: null })
  expect(rowAt(locked).blockedReason).toContain('travel')
  expect(rowAt(missing)).toMatchObject({ registeredAt: null, blockedReason: 'Checkout missing' })

  const linked = await RepoSession.open(old)
  try {
    const current = (await linked.getWorktreeCleanupCandidates()).find((row) => row.path === old)
    expect(current?.blockedReason).toBe('Current worktree')
    await expect(linked.estimateWorktreeCleanup([old])).rejects.toThrow('Current worktree')
    await expect(linked.estimateWorktreeCleanup([main])).rejects.toThrow('Main worktree')
    await expect(linked.estimateWorktreeCleanup([dir])).rejects.toThrow('no longer registered')
  } finally {
    linked.close()
  }
})

test('cleanup checks the reviewed checkout again and keeps the branch on successful removal', async () => {
  const path = await checkout('topic')
  const [row] = await repo.getWorktreeCleanupCandidates()
  const expectedWorktree = { ...row, registeredAt: row.registeredAt! }
  await Bun.write(join(path, 'new-work'), 'keep')
  await expect(repo.removeWorktree(path, { expectedWorktree })).rejects.toThrow('Uncommitted changes')
  expect(await Bun.file(join(path, 'new-work')).text()).toBe('keep')
  await rm(join(path, 'new-work'))
  await runGit(['worktree', 'lock', path], main)
  await expect(repo.removeWorktree(path, { expectedWorktree })).rejects.toThrow('Locked')
  await runGit(['worktree', 'unlock', path], main)
  await runGit(['checkout', '--detach'], path)
  await expect(repo.removeWorktree(path, { expectedWorktree })).rejects.toThrow('changed since the preview')
  await runGit(['checkout', 'topic'], path)
  await utimes(join(path, '.git'), 1000, 1000)
  await expect(repo.removeWorktree(path, { expectedWorktree })).rejects.toThrow('changed since the preview')

  const { worktrees } = await repo.removeWorktree(path, {
    expectedWorktree: { ...expectedWorktree, registeredAt: 1_000_000 },
  })
  expect(worktrees.map((worktree) => worktree.path)).toEqual([main])
  expect((await runGit(['rev-parse', 'topic'], main)).stdout.trim()).toBe(row.headSha!)
})

test('a dirty worktree is removed only when the cleanup allows its uncommitted changes', async () => {
  const path = await checkout('dirty')
  await Bun.write(join(path, 'new-work'), 'keep')
  const [row] = await repo.getWorktreeCleanupCandidates()
  expect(row.dirty).toBe(true)
  const expectedWorktree = { ...row, registeredAt: row.registeredAt! }
  await expect(repo.removeWorktree(path, { allowUncommittedChanges: true })).rejects.toThrow('reviewed cleanup')
  await expect(repo.removeWorktree(path, { expectedWorktree })).rejects.toThrow('Uncommitted changes')

  const { worktrees } = await repo.removeWorktree(path, { expectedWorktree, allowUncommittedChanges: true })
  expect(worktrees.map((worktree) => worktree.path)).toEqual([main])
  expect(await Bun.file(join(path, 'new-work')).exists()).toBe(false)
  expect((await runGit(['rev-parse', 'dirty'], main)).stdout.trim()).toBe(row.headSha!)
})

test.skipIf(process.platform === 'darwin' || process.platform === 'win32')(
  'cleanup can move a worktree to the FreeDesktop trash and unregister it', async () => {
    const dataHome = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = join(dir, 'data')
    try {
      const path = await checkout('trashed')
      await mkdir(join(path, 'cache'))
      await Bun.write(join(path, 'cache', 'ignored'), 'ignored')
      await Bun.write(join(path, 'new-work'), 'keep')
      const [row] = await repo.getWorktreeCleanupCandidates()
      const { worktrees } = await repo.removeWorktree(path, {
        expectedWorktree: { ...row, registeredAt: row.registeredAt! },
        allowUncommittedChanges: true,
        moveToTrash: true,
      })
      expect(worktrees.map((worktree) => worktree.path)).toEqual([main])
      expect(await Bun.file(join(path, '.git')).exists()).toBe(false)
      const trash = join(dir, 'data', 'Trash')
      expect(await Bun.file(join(trash, 'files', 'trashed', 'new-work')).text()).toBe('keep')
      expect(await Bun.file(join(trash, 'files', 'trashed', 'cache', 'ignored')).text()).toBe('ignored')
      const info = await Bun.file(join(trash, 'info', 'trashed.trashinfo')).text()
      expect(info).toContain(`Path=${path.split('/').map(encodeURIComponent).join('/')}\n`)
      expect(info).toMatch(/DeletionDate=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\n/)
      expect((await runGit(['rev-parse', 'trashed'], main)).stdout.trim()).toBe(row.headSha!)

      // A second checkout with the same name gets its own trash entry.
      const again = await checkout('trashed-again', join(dir, 'other', 'trashed'))
      const [next] = await repo.getWorktreeCleanupCandidates()
      await repo.removeWorktree(again, { expectedWorktree: { ...next, registeredAt: next.registeredAt! }, moveToTrash: true })
      expect(await Bun.file(join(trash, 'info', 'trashed.2.trashinfo')).exists()).toBe(true)
      expect(await Bun.file(join(trash, 'files', 'trashed.2', '.gitignore')).exists()).toBe(true)
    } finally {
      if (dataHome === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = dataHome
    }
  })

test('an ignored nested worktree cannot be removed by selecting its parent', async () => {
  const parent = await checkout('parent')
  const [row] = await repo.getWorktreeCleanupCandidates()
  const child = await checkout('child', join(parent, 'cache', 'child'))
  await expect(repo.removeWorktree(parent, { expectedWorktree: { ...row, registeredAt: row.registeredAt! } }))
    .rejects.toThrow('Contains another worktree')
  expect(await Bun.file(join(child, '.git')).exists()).toBe(true)
})

test('disk estimates include ignored files and count only blocks released by the selection', async () => {
  const first = await checkout('first')
  const second = await checkout('second')
  const { stdout: gitDir } = await runGit(['rev-parse', '--absolute-git-dir'], first)
  await Bun.write(join(first, '.git'), `gitdir: ${relative(first, gitDir.trim())}\n`)
  const outside = join(dir, 'external')
  const firstCache = join(first, 'cache')
  const secondCache = join(second, 'cache')
  await Promise.all([mkdir(firstCache), mkdir(secondCache), mkdir(outside)])
  const payload = new Uint8Array(128 * 1024).fill(1)
  const shared = join(firstCache, 'shared')
  await Bun.write(shared, payload)
  await link(shared, join(secondCache, 'shared'))
  await Bun.write(join(outside, 'external'), payload)
  await link(join(outside, 'external'), join(firstCache, 'external-link'))
  // Directory junctions also work without symlink privileges on Windows.
  const shortcut = join(secondCache, 'outside')
  await symlink(outside, shortcut, process.platform === 'win32' ? 'junction' : 'dir')
  const unique = join(firstCache, 'unique')
  await Bun.write(unique, payload)

  async function bytes(path: string) {
    const stat = await lstat(path)
    return process.platform === 'win32' ? stat.size : stat.blocks * 512
  }
  async function checkoutBytes(path: string) {
    const { stdout } = await runGit(['rev-parse', '--absolute-git-dir'], path)
    const privateDir = stdout.trim()
    const entries = [path, join(path, '.git'), join(path, '.gitignore'), join(path, 'cache')]
    entries.push(privateDir, ...(await readdir(privateDir, { recursive: true })).map((entry) => join(privateDir, entry)))
    return (await Promise.all(entries.map(bytes))).reduce((sum, value) => sum + value, 0)
  }
  const firstBytes = await checkoutBytes(first) + await bytes(unique)
  const secondBytes = await checkoutBytes(second) + await bytes(shortcut)
  expect(await repo.estimateWorktreeCleanup([first])).toBe(firstBytes)
  expect(await repo.estimateWorktreeCleanup([second])).toBe(secondBytes)
  expect(await repo.estimateWorktreeCleanup([first, second, first])).toBe(firstBytes + secondBytes + await bytes(shared))
})
