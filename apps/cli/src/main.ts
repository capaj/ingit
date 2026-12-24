/**
 * ingit CLI entry point.
 *
 * This file is compiled into a standalone, self-contained executable with
 * `bun build --compile` (the bun runtime is embedded, so end users need no
 * bun/node install). It also runs directly in dev via `bun apps/cli/src/main.ts`.
 *
 * It locates the bundled client, points the server at it via an env var, starts
 * the server and opens the browser.
 */
import { dirname, join, resolve, isAbsolute } from 'node:path'
import { existsSync, statSync } from 'node:fs'
import {
  inspectRunningIngit,
  repositoryUrl,
  runningIngitNeedsRestart,
  stopRunningIngit,
} from './existing-server.js'

// Baked in at compile time via `bun build --define` (see scripts/build.ts).
const VERSION = process.env.INGIT_VERSION ?? '0.1.0'

interface CliArgs {
  repoPath?: string
  host?: string
  port?: number
  open: boolean
  help: boolean
  version: boolean
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { open: true, help: false, version: false }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case '-h':
      case '--help':
        args.help = true
        break
      case '-v':
      case '--version':
        args.version = true
        break
      case '--no-open':
        args.open = false
        break
      case '--host':
        args.host = argv[++i]
        break
      case '-p':
      case '--port':
        args.port = Number(argv[++i])
        break
      default:
        if (arg && !arg.startsWith('-') && args.repoPath === undefined) {
          args.repoPath = arg
        }
    }
  }

  return args
}

const HELP = `ingit — a local git history & graph viewer

Usage:
  ingit [path] [options]

Arguments:
  path              Folder to open (defaults to the current directory).
                    Its child folders are scanned for git repositories.

Options:
  -p, --port <n>    Preferred port (default 8449; reuses ingit, else next free).
      --host <h>    Host to bind (default 127.0.0.1).
      --no-open     Don't open the browser automatically.
      --no-auto-update  Skip the automatic update check for this launch.
  -v, --version     Print version and exit.
  -h, --help        Show this help and exit.
`

/**
 * In a compiled standalone binary `process.execPath` is the binary itself; in
 * dev it's the `bun` (or `node`) executable. This distinguishes the two so we
 * can resolve the client relative to the binary vs. relative to the repo.
 */
function isCompiledBinary(): boolean {
  return !/[\\/](bun|node)(\.exe)?$/i.test(process.execPath)
}

function resolveClientDist(): string {
  // Platform package layout: <dir>/ingit[.exe], <dir>/client/**
  if (isCompiledBinary()) return join(dirname(process.execPath), 'client')
  // Dev: running from apps/cli/src
  return resolve(import.meta.dir, '../../client/dist')
}

async function openBrowser(url: string): Promise<void> {
  const cmd = process.platform === 'darwin'
    ? ['open', url]
    : process.platform === 'win32'
      ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
      : ['xdg-open', url]
  try {
    Bun.spawn(cmd, { stdout: 'ignore', stderr: 'ignore', stdin: 'ignore' }).unref()
  } catch {
    // Best effort — the URL is printed to the console anyway.
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))

  if (args.help) {
    process.stdout.write(HELP)
    return
  }
  if (args.version) {
    process.stdout.write(`${VERSION}\n`)
    return
  }

  if (args.repoPath !== undefined) {
    const target = isAbsolute(args.repoPath)
      ? args.repoPath
      : resolve(process.cwd(), args.repoPath)
    if (!existsSync(target) || !statSync(target).isDirectory()) {
      console.error(`Not a directory: ${target}`)
      process.exit(1)
    }
    process.chdir(target)
  }

  const preferredPort = args.port
    ?? (process.env.PORT ? Number(process.env.PORT) : 8449)
  const running = await inspectRunningIngit(args.host, preferredPort)
  if (running && !runningIngitNeedsRestart(running.version, VERSION)) {
    const url = repositoryUrl(running.url, process.cwd())
    if (args.open) await openBrowser(url)
    console.log(`ingit is already running at ${running.url}`)
    console.log(`Open ${url} in your browser.`)
    return
  }
  if (running) {
    const runningLabel = running.version ? `ingit ${running.version}` : 'an older ingit version'
    console.log(`${runningLabel} is running at ${running.url}; restarting with ${VERSION}...`)
    await stopRunningIngit(running)
  }

  // Must happen before importing the server, which reads it at module load time.
  process.env.INGIT_CLIENT_DIST = resolveClientDist()

  const { startServer } = await import('@ingit/server')
  const server = await startServer({ host: args.host, port: args.port, version: VERSION })
  const url = repositoryUrl(server.url, process.cwd())

  if (args.open) {
    await openBrowser(url)
  }
  console.log(`\nOpen ${url} in your browser.  Press Ctrl+C to stop.`)
}

main().catch((err) => {
  console.error('Fatal error:', err instanceof Error ? err.message : err)
  process.exit(1)
})
