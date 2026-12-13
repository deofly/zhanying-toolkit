import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, stat as fileStat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { AgentError, type AgentOptions } from '../contracts'
import { CdpClient } from './cdp-client'
import { startExtensionBridge } from './extension-bridge'

export function checkSessionId(id: string) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(id)) {
    throw new AgentError('INVALID_SESSION_ID')
  }
  return id
}
function candidates() {
  if (process.platform === 'darwin') {
    return ['/Applications', join(process.env.HOME ?? '', 'Applications')].flatMap(root => [
      join(root, 'Google Chrome.app/Contents/MacOS/Google Chrome'),
      join(root, 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
    ])
  }
  if (process.platform === 'win32') {
    return [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
      .flatMap(root => root ? [join(root, 'Google/Chrome/Application/chrome.exe'), join(root, 'Microsoft/Edge/Application/msedge.exe')] : [])
  }
  return ['/usr/bin/google-chrome', '/usr/bin/microsoft-edge', '/usr/bin/chromium']
}
async function executable(path: string | undefined) {
  if (!path || !isAbsolute(path)) return false
  try { await access(path, constants.X_OK); return (await fileStat(path)).isFile() } catch { return false }
}
export async function findBrowser(options: Pick<AgentOptions, 'executablePath' | 'resolveBundledBrowser' | 'resolveCachedBrowser'>, allowInstall = false) {
  for (const path of options.executablePath ? [options.executablePath] : candidates()) if (await executable(path)) return path
  const cached = await options.resolveCachedBrowser?.()
  if (await executable(cached)) return cached
  if (allowInstall) {
    const path = await options.resolveBundledBrowser?.()
    if (await executable(path)) return path
  }
}
const ownerFile = '.zhanying-owner.json'
type Owner = { id: string; platform: string; cached: boolean; pid?: number }
async function stat(path: string) {
  try { return await lstat(path) }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
}
function running(pid: number) {
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH' }
}
async function stopBrowser(child: ChildProcess, cdp?: CdpClient) {
  if (child.exitCode === null && child.signalCode === null && child.pid) {
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
    if (cdp?.alive) await cdp.call('Browser.close').catch(() => {})
    else child.kill('SIGTERM')
    await Promise.race([exited, delay(5_000, undefined, { ref: false })])
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await Promise.race([exited, delay(3_000, undefined, { ref: false })])
    }
  }
  cdp?.close()
  if (child.pid && child.exitCode === null && child.signalCode === null) throw new AgentError('BROWSER_STILL_OPEN')
}
async function connect(dir: string, child: ChildProcess, signal: AbortSignal) {
  const deadline = performance.now() + 20_000
  while (performance.now() < deadline) {
    signal.throwIfAborted()
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) throw new AgentError('BROWSER_LAUNCH_FAILED')
    const endpoint = await readFile(join(dir, 'DevToolsActivePort'), 'utf8').catch(() => '')
    const [port, path] = endpoint.trim().split(/\r?\n/)
    if (path) return CdpClient.connect(Number(port), path)
    await delay(100, undefined, { signal })
  }
  throw new AgentError('BROWSER_START_TIMEOUT')
}
export class ProfileManager {
  private readonly profiles: string
  constructor(dataRoot: string) {
    if (!isAbsolute(dataRoot)) throw new AgentError('DATA_ROOT_REQUIRED')
    this.profiles = join(dataRoot, 'profiles')
  }
  private async path(id: string) {
    checkSessionId(id)
    await mkdir(this.profiles, { recursive: true, mode: 0o700 })
    if (!(await lstat(this.profiles)).isDirectory()) throw new AgentError('UNSAFE_PROFILE')
    const dir = join(this.profiles, id)
    const info = await stat(dir)
    if (info && !info.isDirectory()) throw new AgentError('UNSAFE_PROFILE')
    return dir
  }
  async owner(id: string): Promise<Owner | undefined> {
    const dir = await this.path(id)
    if (!await stat(dir)) return
    const path = join(dir, ownerFile)
    if (!(await stat(path))?.isFile()) throw new AgentError('UNOWNED_PROFILE')
    const owner: Owner = JSON.parse(await readFile(path, 'utf8'))
    if (owner.id !== id || !owner.platform) throw new AgentError('UNOWNED_PROFILE')
    return owner
  }
  private async save(dir: string, owner: Owner) {
    const tmp = join(dir, ownerFile + '.' + randomUUID() + '.tmp')
    await writeFile(tmp, JSON.stringify(owner), { flag: 'wx', mode: 0o600 })
    await rename(tmp, join(dir, ownerFile))
  }
  private async unlocked(id: string) {
    const owner = await this.owner(id)
    if (owner?.pid && running(owner.pid)) throw new AgentError('PROFILE_IN_USE')
    return owner
  }
  async promote(from: string, to: string) {
    const owner = await this.unlocked(from)
    if (!owner) throw new AgentError('SESSION_MISSING')
    const source = await this.path(from)
    const target = await this.path(to)
    if (await stat(target)) throw new AgentError('PROFILE_EXISTS')
    await rename(source, target)
    try { await this.save(target, { ...owner, pid: undefined, id: to }) }
    catch (error) { await rename(target, source); throw error }
  }
  async destroy(id: string) {
    if (await this.unlocked(id)) await rm(await this.path(id), { recursive: true, force: true, maxRetries: 3 })
  }
  async launch(id: string, platform: string, domains: string[], executablePath: string,
    notify: () => void, signal: AbortSignal) {
    const dir = await this.path(id)
    const prior = await this.unlocked(id)
    if (prior && prior.platform !== platform) throw new AgentError('PLATFORM_MISMATCH')
    const owner = prior ?? { id, platform, cached: false }
    if (!prior) {
      await mkdir(dir, { mode: 0o700 })
      await this.save(dir, owner)
    }
    // Chromium caches an unpacked extension service worker by its loading path.
    // A new process must read its own ephemeral bridge and the current signed hosts.
    // Rotate only the generated extension, retaining the exact project profile.
    const observerRoot = join(dir, '.zhanying-observer')
    if (observerRoot.includes(',')) throw new AgentError('UNSAFE_PROFILE')
    await rm(observerRoot, { force: true, recursive: true })
    await mkdir(observerRoot, { mode: 0o700 })
    const extension = join(observerRoot, randomUUID())
    await rm(join(dir, 'DevToolsActivePort'), { force: true })
    const bridge = await startExtensionBridge(extension, domains, notify)
    const child = spawn(executablePath, [
      '--user-data-dir=' + dir, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      '--no-first-run', '--no-default-browser-check', '--load-extension=' + extension, '--new-window', 'about:blank'
    ], { stdio: 'ignore', windowsHide: false })
    child.once('error', () => {})
    child.once('exit', notify)
    let cdp: CdpClient | undefined
    try {
      owner.pid = child.pid
      await this.save(dir, owner)
      cdp = await connect(dir, child, signal)
      const page = await cdp.attachPage()
      return {
        page,
        openBackgroundPage: () => cdp!.openBackgroundPage(),
        online: () => !!cdp?.alive && child.exitCode === null && child.signalCode === null,
        extensionConnected: bridge.connected,
        markAuthenticated: async (cached: boolean) => {
          if (owner.cached === cached) return
          owner.cached = cached
          await this.save(dir, owner)
        },
        close: async () => {
          try { await stopBrowser(child, cdp) } finally { await bridge.close() }
          owner.pid = undefined
          await this.save(dir, owner)
        }
      }
    } catch (error) {
      try { await stopBrowser(child, cdp) } finally { await bridge.close() }
      throw error
    }
  }
}
export type BrowserRuntime = Awaited<ReturnType<ProfileManager['launch']>>

/** For host-owned cleanup when no recipe is available. A running browser must be closed first. */
export async function destroyProfile(dataRoot: string, sessionId: string): Promise<void> {
  await new ProfileManager(dataRoot).destroy(sessionId)
}
