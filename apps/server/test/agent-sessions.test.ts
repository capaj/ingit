import { describe, expect, test } from 'bun:test'
import { copyFile, link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  classifyAgentProcess,
  codexDesktopAppPath,
  detectAgent,
  listAgentSessions,
} from '../src/agent-sessions.js'
import type { ProcessInfo } from '../src/darwin-processes.js'

function processInfo(overrides: Partial<ProcessInfo>): ProcessInfo {
  return {
    pid: 123,
    ppid: 1,
    comm: '',
    state: '',
    ttyNr: 0,
    tty: null,
    cpuTicks: 0,
    argv: [],
    command: '',
    exe: '',
    cwd: 'C:\\code\\repo',
    ...overrides,
  }
}

describe('listAgentSessions', () => {
  test.skipIf(process.platform !== 'linux')('lists a live Claude Desktop session without a terminal', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ingit-claude-desktop-'))
    const executable = join(home, 'claude')
    const registryDir = join(home, '.claude', 'sessions')
    const worktree = join(home, 'worktree')
    let child: Bun.Subprocess | undefined

    try {
      await symlink(process.execPath, executable)
      await mkdir(registryDir, { recursive: true })
      await mkdir(worktree)
      await writeFile(join(worktree, '.git'), 'gitdir: ../repo/.git/worktrees/task\n')
      child = Bun.spawn([executable, '-e', 'setInterval(() => {}, 1000)'], {
        cwd: home, detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
      })
      await writeFile(join(registryDir, `${child.pid}.json`), JSON.stringify({
        entrypoint: 'claude-desktop', cwd: worktree, name: 'Desktop task', nameSource: 'user', status: 'busy',
      }))

      const scan = Bun.spawn([process.execPath, '-e', `
        import { listAgentSessions } from ${JSON.stringify(import.meta.resolve('../src/agent-sessions.ts'))}
        const { sessions } = await listAgentSessions()
        console.log(JSON.stringify(sessions.find(({ pid }) => pid === ${child.pid}) ?? null))
      `], { env: { ...process.env, HOME: home }, stdout: 'pipe', stderr: 'inherit' })
      const session = await new Response(scan.stdout).json()

      expect(await scan.exited).toBe(0)
      expect(session).toMatchObject({
        pid: child.pid, agent: 'claude', kind: 'ide', ide: 'Claude Desktop', tty: null,
        cwd: worktree, gitRoot: worktree, title: 'Desktop task', busy: true,
      })
    } finally {
      child?.kill()
      await child?.exited
      await rm(home, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform !== 'darwin')('lists sessions without procfs on macOS', async () => {
    const result = await listAgentSessions()

    expect(Array.isArray(result.sessions)).toBe(true)
    expect(result.capabilities.displayServer).toBe('aqua')
  })

  test.skipIf(process.platform !== 'win32')('finds a live Windows Codex process', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ingit-windows-agent-'))
    const executable = join(cwd, 'codex.exe')
    await link(process.execPath, executable).catch(() => copyFile(process.execPath, executable))

    const child = Bun.spawn([executable, '-e', 'setInterval(() => {}, 1000)'], {
      cwd,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    })

    try {
      let session: Awaited<ReturnType<typeof listAgentSessions>>['sessions'][number] | undefined
      for (let attempt = 0; attempt < 20; attempt++) {
        session = (await listAgentSessions()).sessions.find((candidate) => candidate.pid === child.pid)
        if (session) break
        await sleep(100)
      }
      expect(session).toMatchObject({
        pid: child.pid,
        agent: 'codex',
        kind: 'terminal',
        focusable: false,
      })
      expect(resolve(session?.cwd ?? '').toLowerCase()).toBe(resolve(cwd).toLowerCase())
    } finally {
      child.kill()
      await child.exited
      await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
})

describe('macOS Codex desktop sessions', () => {
  const desktopProcess = (app: string) => processInfo({
    exe: `${app}/Contents/Resources/codex`,
    comm: `${app}/Contents/Resources/codex`,
    argv: [`${app}/Contents/Resources/codex`, '-c', 'key=value', 'app-server'],
    cwd: '/Users/me/project',
  })

  test.each(['/Applications/ChatGPT.app', '/Users/me/Applications/Codex Preview.app'])(
    'recognizes the app-server inside %s as a desktop session', (app) => {
      const info = desktopProcess(app)
      expect(codexDesktopAppPath(info, 'darwin')).toBe(app)
      expect(classifyAgentProcess(info, 'codex', 'darwin')).toMatchObject({
        kind: 'ide', tty: null, ide: app.split('/').at(-1)!.replace('.app', ''),
      })
    },
  )

  test('selects the outer application instead of a nested helper', () => {
    const info = desktopProcess('/Applications/ChatGPT.app/Contents/Helpers/Service.app')
    expect(codexDesktopAppPath(info, 'darwin')).toBe('/Applications/ChatGPT.app')
  })

  test('does not activate a desktop app for CLI, extension, or non-macOS sessions', () => {
    const info = desktopProcess('/Applications/ChatGPT.app')
    expect(codexDesktopAppPath({ ...info, argv: [info.exe, 'exec'] }, 'darwin')).toBeNull()
    expect(codexDesktopAppPath({ ...info, exe: '/Users/me/.vscode/extensions/openai/bin/codex' }, 'darwin')).toBeNull()
    expect(codexDesktopAppPath(info, 'linux')).toBeNull()
  })
})

describe('Windows agent process classification', () => {
  test('detects a version-pinned Claude Code process as a terminal session', () => {
    const info = processInfo({
      comm: '2.1.207.exe',
      exe: 'C:\\Users\\me\\.local\\share\\claude\\versions\\2.1.207.exe',
      argv: ['C:\\Users\\me\\.local\\share\\claude\\versions\\2.1.207.exe'],
      command: '"C:\\Users\\me\\.local\\share\\claude\\versions\\2.1.207.exe"',
    })

    expect(detectAgent(info, 'win32')).toBe('claude')
    expect(classifyAgentProcess(info, 'claude', 'win32')).toMatchObject({
      kind: 'terminal',
      cwd: 'C:\\code\\repo',
      tty: null,
    })
  })

  test('detects an older Node-hosted Claude Code process', () => {
    const info = processInfo({
      comm: 'node.exe',
      exe: 'C:\\Program Files\\nodejs\\node.exe',
      argv: [
        'C:\\Program Files\\nodejs\\node.exe',
        'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js',
      ],
      command: '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"',
    })

    expect(detectAgent(info, 'win32')).toBe('claude')
  })

  test('detects Codex while excluding infrastructure and desktop-shell processes', () => {
    const cli = processInfo({
      comm: 'codex.exe',
      exe: 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\codex.exe',
      argv: ['codex.exe'],
      command: 'codex.exe',
    })
    expect(detectAgent(cli, 'win32')).toBe('codex')
    expect(detectAgent({ ...cli, argv: ['codex.exe', 'mcp-server'] }, 'win32')).toBeNull()
    expect(detectAgent({
      ...cli,
      exe: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\Codex.exe',
      command: '"C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\Codex.exe"',
    }, 'win32')).toBeNull()
  })

  test('recognizes Windows IDE extension paths', () => {
    const info = processInfo({
      comm: 'claude.exe',
      exe: 'C:\\Users\\me\\.vscode\\extensions\\anthropic.claude-code\\claude.exe',
      argv: ['claude.exe'],
      command: 'C:\\Users\\me\\.vscode\\extensions\\anthropic.claude-code\\claude.exe',
    })

    expect(classifyAgentProcess(info, 'claude', 'win32')).toMatchObject({
      kind: 'ide',
      ide: 'vscode',
    })
  })
})
