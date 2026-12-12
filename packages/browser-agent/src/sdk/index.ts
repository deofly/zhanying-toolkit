import {
  AgentError, type AgentEvent, type AgentOptions, type BrowserAgentPlugin, type BrowserAuthState,
  type CollectionParams, type SessionState, type SignedSiteCollectorRecipe, type WatcherConfig,
  type WatcherEvent, type WatcherHandle
} from '../contracts'
import { checkSessionId, findBrowser, ProfileManager, type BrowserRuntime } from '../core/profile-manager'
import { compareVersions, canonicalRecipe, periods, verifyRecipe } from '../core/recipe-engine'
import { TabQueue } from '../core/tab-queue'
import { PageObserver } from '../core/observer'
import { assertNavigation } from '../core/read-only-enforcer'
export * from '../contracts'
export { canonicalRecipe, validateRecipe, verifyRecipe } from '../core/recipe-engine'

export const agentVersion: string = require('../../package.json').version
function errorCode(error: unknown) {
  return error instanceof AgentError ? error.code : 'OBSERVER_UNAVAILABLE'
}
function validInterval(value: number) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new AgentError('INTERVAL_REQUIRED')
}
class Session {
  private readonly queue: TabQueue
  private readonly watchers = new Set<WatcherHandle & { pause(code: string): void }>()
  private observer?: PageObserver
  private runtime?: BrowserRuntime
  private checking = false
  private active = true
  private auth?: BrowserAuthState
  private extensionConnected?: boolean
  private scope = new AbortController()
  private readonly emit: (event: AgentEvent) => void
  constructor(readonly id: string, private readonly profiles: ProfileManager,
    private readonly options: AgentOptions, public recipe: SignedSiteCollectorRecipe) {
    this.queue = new TabQueue(options.minIntervalMs)
    this.emit = event => { if (this.active) options.onEvent?.(event) }
  }
  private run<T>(fn: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal) {
    const signal = parent ? AbortSignal.any([parent, this.scope.signal]) : this.scope.signal
    return this.queue.run(fn, signal, this.recipe.host?.minIntervalMs)
  }
  private notify = () => {
    if (this.checking || !this.active) return
    this.checking = true
    void this.check().catch(() => {}).finally(() => { this.checking = false })
  }
  private async update(state: BrowserAuthState) {
    const extensionConnected = !!this.runtime?.extensionConnected()
    if (!this.active || (this.auth === state && this.extensionConnected === extensionConnected)) return
    const changed = this.auth !== state
    this.extensionConnected = extensionConnected
    this.auth = state
    if (state !== 'logged_in') {
      for (const watcher of this.watchers) watcher.pause(state)
    }
    if (changed && (state === 'unauthenticated' || state === 'captcha_required')) {
      await this.observer?.focus().catch(() => {})
    }
    if (this.runtime?.online()) await this.runtime.markAuthenticated(state === 'logged_in')
    this.emit({
      type: !changed ? 'session.auth_changed' : state === 'captcha_required' ? 'session.captcha_required'
        : state === 'unauthenticated' ? 'session.auth_required' : 'session.auth_changed',
      ...this.snapshot(state)
    })
  }
  private snapshot(state: BrowserAuthState): SessionState {
    return { sessionId: this.id, platform: this.recipe.platform, authState: state,
      extensionConnected: !!this.runtime?.extensionConnected() }
  }
  private async refresh() {
    let state: BrowserAuthState
    if (this.runtime?.online() && this.observer) {
      state = await this.observer.check().then(s => s.state).catch(() => 'unauthenticated' as const)
    } else if (!await findBrowser(this.options)) state = 'browser_missing'
    else state = (await this.profiles.owner(this.id))?.cached ? 'offline_cached' : 'unauthenticated'
    await this.update(state)
    return state
  }
  check() { return this.run(() => this.refresh()) }
  ensure(url?: string) {
    return this.run(async signal => {
      if (url) {
        assertNavigation(url, this.recipe.allowedDomains)
        const declared = url === this.recipe.authDetection.startUrl ||
          Object.values(this.recipe.collectors).some(c => c.entryUrl === url || Object.values(c.periodUrls ?? {}).includes(url))
        if (!declared) throw new AgentError('UNSIGNED_NAVIGATION')
      }
      if (!this.runtime?.online()) {
        await this.cleanup()
        const path = await findBrowser(this.options, true)
        if (!path) {
          await this.update('browser_missing')
          return this.snapshot('browser_missing')
        }
        signal.throwIfAborted()
        this.runtime = await this.profiles.launch(this.id, this.recipe.platform, this.recipe.allowedDomains, path, this.notify, signal)
        this.observer = new PageObserver(this.runtime.page, this.recipe, this.notify)
        try { await this.observer.init() }
        catch (error) { await this.cleanup(); throw error }
      }
      if (url && this.auth !== 'captcha_required') await this.observer!.navigate(url, signal)
      return this.snapshot(await this.refresh())
    })
  }
  focus() {
    if (!this.runtime?.online() || !this.observer) return Promise.reject(new AgentError('SESSION_OFFLINE'))
    return this.observer.focus()
  }
  async replace(next: SignedSiteCollectorRecipe) {
    this.scope.abort(new AgentError('RECIPE_CHANGED'))
    this.scope = new AbortController()
    const prior = this.recipe
    this.recipe = next
    await this.run(async () => {
      if (!this.runtime?.online()) return
      if (prior.allowedDomains.join() !== next.allowedDomains.join()) {
        await this.cleanup()
        await this.refresh()
        return
      }
      await this.observer?.stop()
      this.observer = new PageObserver(this.runtime.page, next, this.notify)
      await this.observer.init()
      await this.refresh()
    })
  }
  inspect<T>(action: (observer: PageObserver, signal: AbortSignal) => Promise<T>, parent?: AbortSignal) {
    return this.run(async signal => {
      if (!this.observer || !this.runtime?.online()) {
        await this.refresh()
        throw new AgentError('SESSION_OFFLINE')
      }
      const auth = await this.refresh()
      if (auth !== 'logged_in') throw new AgentError(auth)
      signal.throwIfAborted()
      try { return await action(this.observer, signal) }
      catch (error) {
        if (!signal.aborted) await this.refresh()
        throw error
      }
    }, parent)
  }
  collect(key: string, params: CollectionParams, signal?: AbortSignal) {
    const { period, wantFrame } = params
    if ((period !== undefined && !periods.includes(period)) || (wantFrame !== undefined && typeof wantFrame !== 'boolean')) {
      return Promise.reject(new AgentError('INVALID_PARAMETERS'))
    }
    return this.inspect((observer, scope) => observer.collect(this.id, key, { period, wantFrame }, scope, this.emit), signal)
  }
  watch(config: WatcherConfig, callback: (event: WatcherEvent) => void) {
    const { intervalMs, collectorKey, period, wantFrame } = config
    validInterval(intervalMs)
    if (!Object.hasOwn(this.recipe.collectors, collectorKey)) throw new AgentError('COLLECTOR_MISSING')
    let timer: NodeJS.Timeout | undefined
    const controller = new AbortController()
    const handle = {
      pause: (code: string) => {
        handle.stop()
        try { callback({ type: 'paused', code }) } catch { /* Observer already stopped. */ }
      },
      stop: () => {
        clearTimeout(timer)
        controller.abort()
        this.watchers.delete(handle)
      }
    }
    this.watchers.add(handle)
    const tick = async () => {
      let event: WatcherEvent
      try {
        const result = await this.collect(collectorKey, { period, wantFrame }, controller.signal)
        event = { type: 'snapshot', result }
      } catch (error) {
        event = { type: this.auth === 'logged_in' ? 'error' : 'paused', code: errorCode(error) }
      }
      if (controller.signal.aborted || !this.active) return
      try { callback(event) } catch { handle.stop() }
      if (event.type === 'paused') handle.stop()
      if (!controller.signal.aborted) timer = setTimeout(tick, intervalMs)
    }
    void tick()
    return handle
  }
  private async cleanup() {
    await this.observer?.stop().catch(() => {})
    await this.runtime?.close()
    this.runtime = undefined
    this.observer = undefined
    this.auth = undefined
  }
  async close() {
    this.active = false
    for (const watcher of this.watchers) watcher.stop()
    await this.queue.stop()
    await this.cleanup()
  }
}
export function createBrowserAgent(config: AgentOptions): BrowserAgentPlugin {
  validInterval(config.minIntervalMs)
  const options = { ...config, publicKeys: Object.freeze({ ...config.publicKeys }) }
  const recipes = new Map<string, SignedSiteCollectorRecipe>()
  const profiles = new ProfileManager(options.dataRoot)
  const sessions = new Map<string, Session>()
  const busy = new Map<string, Promise<void>>()
  let disposed = false
  const assertOpen = () => { if (disposed) throw new AgentError('AGENT_CLOSED') }
  const session = (id: string) => {
    assertOpen()
    const entry = sessions.get(checkSessionId(id))
    if (!entry || busy.has(id)) throw new AgentError('SESSION_MISSING')
    return entry
  }
  async function exclusive(ids: string[], action: () => Promise<void>) {
    ids.forEach(checkSessionId)
    const locks = ids.map(id => busy.get(id))
    const task = Promise.allSettled(locks).then(action)
    for (const id of ids) busy.set(id, task)
    try { await task }
    finally { for (const id of ids) if (busy.get(id) === task) busy.delete(id) }
  }
  async function stop(id: string) {
    const entry = sessions.get(id)
    if (!entry) return
    await entry.close()
    sessions.delete(id)
  }
  return {
    async loadSignedRecipe(input) {
      assertOpen()
      let recipe: SignedSiteCollectorRecipe
      try {
        recipe = verifyRecipe(input, options.publicKeys, agentVersion)
        const prior = recipes.get(recipe.platform)
        if (prior) {
          if (compareVersions(prior.version, recipe.version) > 0) throw new AgentError('RECIPE_DOWNGRADE')
          if (prior.version === recipe.version) {
            if (canonicalRecipe(prior) !== canonicalRecipe(recipe)) throw new AgentError('VERSION_CONFLICT')
            return { ok: true, version: recipe.version }
          }
        }
      } catch (error) {
        const platform = typeof input?.platform === 'string' && /^[\w.-]{1,100}$/.test(input.platform) ? input.platform : ''
        options.onEvent?.({ type: 'recipe.rejected', platform, code: errorCode(error) })
        throw error
      }
      recipes.set(recipe.platform, recipe)
      await Promise.all([...sessions.values()].filter(s => s.recipe.platform === recipe.platform).map(async s => {
        try { await s.replace(recipe) } catch (error) { await exclusive([s.id], () => stop(s.id)); throw error }
      }))
      return { ok: true, version: recipe.version }
    },
    async ensureSession(id, { platform, openUrl }) {
      assertOpen()
      checkSessionId(id)
      if (busy.has(id)) throw new AgentError('SESSION_BUSY')
      const recipe = recipes.get(platform)
      if (!recipe) throw new AgentError('SIGNED_RECIPE_REQUIRED')
      let entry = sessions.get(id)
      if (entry && entry.recipe.platform !== platform) throw new AgentError('PLATFORM_MISMATCH')
      if (!entry) {
        entry = new Session(id, profiles, options, recipe)
        sessions.set(id, entry)
      }
      return entry.ensure(openUrl)
    },
    async focusWindow(id) { await session(id).focus() },
    async getAuthState(id) {
      assertOpen()
      if (sessions.has(checkSessionId(id))) return session(id).check()
      if (!await findBrowser(options)) return 'browser_missing'
      return (await profiles.owner(id))?.cached ? 'offline_cached' : 'unauthenticated'
    },
    async promoteSession(from, to) {
      assertOpen()
      if (from === to) throw new AgentError('INVALID_PROMOTION')
      return exclusive([from, to], async () => {
        if (sessions.has(to)) throw new AgentError('PROFILE_EXISTS')
        await stop(from)
        await profiles.promote(from, to)
      })
    },
    async closeSession(id) { await exclusive([id], () => stop(id)) },
    async destroySession(id) {
      assertOpen()
      await exclusive([id], async () => { await stop(id); await profiles.destroy(id) })
    },
    async collectOnce(id, key, params = {}, signal) { return session(id).collect(key, params, signal) },
    async startWatcher(id, config, cb) { return session(id).watch(config, cb) },
    async accessibilitySnapshot(id) { return session(id).inspect(o => o.accessibilitySnapshot()) },
    async networkCaptureSample(id) { return session(id).inspect(o => o.networkCaptureSample()) },
    async dispose() {
      disposed = true
      recipes.clear()
      await Promise.all([...sessions.keys()].map(id => exclusive([id], () => stop(id))))
      await Promise.all(busy.values())
    }
  }
}
export { destroyProfile } from '../core/profile-manager'
