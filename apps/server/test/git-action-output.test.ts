import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { call } from '@orpc/server'
import { RepoSession, runGit } from '@ingit/git-core'
import type { CheckoutEvent } from '@ingit/rpc-contract'
import { router, sessionManager } from '../src/rpc-router.js'

let repo: string
let session: RepoSession
let getSession: ReturnType<typeof spyOn<typeof sessionManager, 'getSession'>>

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'ingit-action-output-'))
  await runGit(['init', '--initial-branch=main'], repo)
  await runGit(['config', 'user.name', 'Test'], repo)
  await runGit(['config', 'user.email', 'test@example.com'], repo)
  await runGit(['config', 'core.hooksPath', '.git/hooks'], repo)
  await runGit(['commit', '--allow-empty', '-m', 'base'], repo)
  await runGit(['branch', 'topic'], repo)
  await Bun.write(join(repo, 'draft'), 'in progress')
  session = await RepoSession.open(repo)
  getSession = spyOn(sessionManager, 'getSession').mockReturnValue(session)
})

afterEach(async () => {
  getSession.mockRestore()
  session.close()
  await rm(repo, { recursive: true, force: true })
})

test('streams a running hook before checkout exits, then reports stash restoration and completion', async () => {
  const hook = join(repo, '.git/hooks/post-checkout')
  await Bun.write(hook, [
    '#!/bin/sh',
    "printf 'hook is waiting' >&2",
    'for i in 1 2 3 4 5 6 7 8 9 10; do',
    '  test -f .git/release-hook && exit 0',
    '  sleep 0.25',
    'done',
    'exit 1',
  ].join('\n'))
  await chmod(hook, 0o755)
  const events: CheckoutEvent[] = []
  for await (const event of await call(router.checkout, { repoId: session.repoId, ref: 'topic' })) {
    events.push(event)
    if (event.type === 'output' && event.text.includes('hook is waiting')) {
      await expect(session.checkout('main')).rejects.toThrow('already running')
      await Bun.write(join(repo, '.git/release-hook'), '')
    }
  }
  expect(events.at(-1)).toEqual({ type: 'complete' })
  expect(events).toContainEqual({ type: 'command', args: ['checkout', '--progress', '--ignore-other-worktrees', 'topic'] })
  expect(events).toContainEqual({ type: 'command', args: ['stash', 'pop', 'stash@{0}'] })
  expect(events.some((e) => e.type === 'output' && e.stream === 'stdout' && e.text.includes('Saved working directory'))).toBe(true)
  expect(await Bun.file(join(repo, 'draft')).text()).toBe('in progress')
})

test('keeps the failed command and recovery output before the error result', async () => {
  const events = await Array.fromAsync(await call(router.checkout, { repoId: session.repoId, ref: 'missing' }))
  const failed = events.findIndex((e) => e.type === 'command' && e.args[0] === 'checkout')
  const restored = events.findIndex((e) => e.type === 'command' && e.args[0] === 'stash' && e.args[1] === 'pop')
  expect(failed).toBeGreaterThan(-1)
  expect(restored).toBeGreaterThan(failed)
  expect(events.slice(failed, restored).some((e) => e.type === 'output' && e.stream === 'stderr' && e.text.includes('missing'))).toBe(true)
  expect(events.at(-1)).toMatchObject({ type: 'complete', error: expect.stringContaining('missing') })
  expect(await Bun.file(join(repo, 'draft')).text()).toBe('in progress')
})

test('disconnecting the output stream still restores the original changes', async () => {
  const checkout = session.checkout.bind(session)
  let finished!: Promise<void>
  const spy = spyOn(session, 'checkout').mockImplementation((...args) => {
    finished = checkout(...args)
    return finished
  })
  try {
    const stream = await call(router.checkout, { repoId: session.repoId, ref: 'topic' })
    for await (const event of stream) {
      if (event.type === 'command' && event.args[0] === 'checkout') break
    }
    await finished
    expect((await runGit(['branch', '--show-current'], repo)).stdout.trim()).toBe('topic')
    expect(await Bun.file(join(repo, 'draft')).text()).toBe('in progress')
    expect(await session.getStashes()).toHaveLength(0)
  } finally {
    spy.mockRestore()
  }
})

test('streams a merge hook before it exits and keeps concurrent ref commands in their own transcript', async () => {
  for (const branch of ['topic', 'main']) {
    await runGit(['switch', branch], repo)
    await runGit(['commit', '--allow-empty', '-m', branch], repo)
  }
  const hook = join(repo, '.git/hooks/pre-merge-commit')
  await Bun.write(hook, [
    '#!/bin/sh',
    "printf 'validating merge' >&2",
    'for i in 1 2 3 4 5 6 7 8 9 10; do',
    '  test -f .git/release-hook && exit 0',
    '  sleep 0.25',
    'done',
    'exit 1',
  ].join('\n'))
  await chmod(hook, 0o755)
  const { repoId } = session
  const sha = (await runGit(['rev-parse', 'HEAD'], repo)).stdout.trim()
  const tagCommand = { type: 'command', args: ['tag', 'parallel', sha] }
  const events = []
  for await (const event of await call(router.graphAction.mergeRef, { repoId, refName: 'topic' })) {
    events.push(event)
    if (event.type === 'output' && event.stream === 'stderr' && event.text.includes('validating merge')) {
      const tag = await Array.fromAsync(await call(router.graphAction.refAction, {
        repoId, action: 'create-tag', refName: 'parallel', sha,
      }))
      expect(tag).toContainEqual(tagCommand)
      expect(tag.at(-1)).toMatchObject({ type: 'complete', result: { ok: true } })
      await Bun.write(join(repo, '.git/release-hook'), '')
    }
  }
  expect(events).toContainEqual({ type: 'command', args: ['merge', '--no-ff', '--no-edit', 'topic'] })
  expect(events).not.toContainEqual(tagCommand)
  expect(events.at(-1)).toMatchObject({ type: 'complete', result: { headSha: expect.any(String) } })
})

test('reports the real conflict when a merge from a graph node fails', async () => {
  for (const branch of ['topic', 'main']) {
    await runGit(['switch', branch], repo)
    await Bun.write(join(repo, 'conflicting-file'), branch)
    await runGit(['add', 'conflicting-file'], repo)
    await runGit(['commit', '-m', branch], repo)
  }
  const { repoId } = session
  const merge = await Array.fromAsync(await call(router.graphAction.mergeRef, { repoId, refName: 'topic' }))
  expect(merge).toContainEqual({ type: 'command', args: ['merge', '--no-ff', '--no-edit', 'topic'] })
  expect(merge.some((event) => event.type === 'output' && event.text.includes('CONFLICT'))).toBe(true)
  expect(merge.at(-1)).toMatchObject({ type: 'failure', message: expect.stringContaining('CONFLICT') })

  expect((await runGit(['ls-files', '--unmerged'], repo)).stdout).toContain('conflicting-file')
})

test('streams the selected remote and preserves the explicit force-with-lease retry after a rejected push', async () => {
  const { repoId } = session
  const remotePath = join(repo, '.git', 'test-remote.git')
  await runGit(['init', '--bare', remotePath], repo)
  await runGit(['remote', 'add', 'backup', remotePath], repo)
  const sha = (await runGit(['rev-parse', 'topic'], repo)).stdout.trim()
  await runGit(['commit', '--allow-empty', '-m', 'Advance main'], repo)
  await runGit(['push', 'backup', 'main:topic'], repo)

  const input = { repoId, action: 'push' as const, refName: 'topic', sha, remote: 'backup' }
  const rejected = await Array.fromAsync(await call(router.graphAction.refAction, input))
  expect(rejected).toContainEqual({ type: 'command', args: ['push', '--progress', 'backup', 'topic'] })
  expect(rejected.at(-1)).toMatchObject({ type: 'failure', code: 'CONFLICT', data: { reason: 'non-fast-forward' } })
  expect(rejected.some((e) => e.type === 'output' && e.text.includes('[rejected]'))).toBe(true)

  const forced = await Array.fromAsync(await call(router.graphAction.refAction, { ...input, force: true }))
  expect(forced).toContainEqual({ type: 'command', args: ['push', '--progress', '--force-with-lease', 'backup', 'topic'] })
  expect(forced.at(-1)).toMatchObject({ type: 'complete', result: { ok: true } })
  expect((await runGit(['rev-parse', 'topic'], remotePath)).stdout.trim()).toBe(sha)
})
