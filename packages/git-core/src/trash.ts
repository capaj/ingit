import { existsSync } from 'node:fs'
import { lstat, mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { readStreamText } from './bun-process.js'

async function run(command: string[], env?: Record<string, string>) {
  const proc = Bun.spawn(command, {
    stdin: null, stdout: 'pipe', stderr: 'pipe',
    ...(env ? { env: { ...process.env, ...env } } : {}),
  })
  const [code, stderr] = await Promise.all([proc.exited, readStreamText(proc.stderr), readStreamText(proc.stdout)])
  if (code !== 0) throw new Error(stderr.trim() || `${command[0]} exited with code ${code}`)
}

function localTimestamp(date: Date) {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

async function isTrashDir(path: string, device: number) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  return (await stat(path)).dev === device
}

/**
 * Picks the FreeDesktop trash on the same filesystem as `path`, so moving the
 * checkout is a rename instead of a copy. https://specifications.freedesktop.org/trash-spec/
 */
async function freedesktopTrashDir(path: string, device: number): Promise<{ dir: string; top?: string }> {
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
  const home = join(dataHome, 'Trash')
  try {
    if (await isTrashDir(home, device)) return { dir: home }
  } catch {
    // Fall back to the trash at the top of the checkout's filesystem.
  }
  let top = dirname(path)
  while (dirname(top) !== top && (await stat(dirname(top))).dev === device) top = dirname(top)
  const uid = String(process.getuid?.() ?? '')
  const shared = join(top, '.Trash')
  try {
    const info = await lstat(shared)
    // The spec only trusts an admin-made .Trash with the sticky bit, never a symlink.
    if (info.isDirectory() && (info.mode & 0o1000) && await isTrashDir(join(shared, uid), device)) {
      return { dir: join(shared, uid), top }
    }
  } catch {
    // No shared trash. Use this user's own directory instead.
  }
  const own = join(top, `.Trash-${uid}`)
  if (await isTrashDir(own, device)) return { dir: own, top }
  throw new Error(`No trash is available on the filesystem of ${path}`)
}

async function moveToFreedesktopTrash(path: string) {
  const { dir, top } = await freedesktopTrashDir(path, (await lstat(path)).dev)
  await Promise.all(['files', 'info'].map((name) => mkdir(join(dir, name), { recursive: true, mode: 0o700 })))
  const original = (top ? relative(top, path) : path).split(sep).map(encodeURIComponent).join('/')
  const contents = `[Trash Info]\nPath=${original}\nDeletionDate=${localTimestamp(new Date())}\n`
  const base = basename(path)
  for (let attempt = 1; attempt < 10_000; attempt++) {
    const name = attempt === 1 ? base : `${base}.${attempt}`
    const info = join(dir, 'info', `${name}.trashinfo`)
    const destination = join(dir, 'files', name)
    // Creating the info file exclusively reserves the name against other trashers.
    try {
      await writeFile(info, contents, { flag: 'wx', mode: 0o600 })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw err
    }
    try {
      // rename() would silently replace an empty directory left without an info file.
      if (existsSync(destination)) {
        await unlink(info)
        continue
      }
      await rename(path, destination)
      return
    } catch (err) {
      await unlink(info).catch(() => {})
      throw err
    }
  }
  throw new Error(`Could not choose a name in the trash for ${path}`)
}

/** Moves a file or directory to the desktop trash, where the user can restore it. */
export async function moveToTrash(path: string): Promise<void> {
  if (process.platform === 'darwin') {
    // macOS 15 ships a trash command. Older releases go through Finder.
    if (existsSync('/usr/bin/trash')) return run(['/usr/bin/trash', path])
    return run(['osascript', '-e', 'on run argv',
      '-e', 'tell application "Finder" to delete (POSIX file (item 1 of argv) as alias)',
      '-e', 'end run', path])
  }
  if (process.platform === 'win32') {
    return run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -AssemblyName Microsoft.VisualBasic; '
      + '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('
      + '$env:INGIT_TRASH_PATH, "OnlyErrorDialogs", "SendToRecycleBin", "ThrowException")'],
    { INGIT_TRASH_PATH: path })
  }
  return moveToFreedesktopTrash(path)
}
