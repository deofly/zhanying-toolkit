import {
  AgentError, type AgentEvent, type AgentOptions, type BrowserAgentPlugin, type BrowserAuthState,
  type CollectionParams, type SessionState, type SignedSiteCollectorRecipe, type WatcherConfig,
  type WatcherEvent, type WatcherHandle
} from '../contracts'
import { checkSessionId, findBrowser, ProfileManager, type BrowserRuntime } from '../core/profile-manager'
import { compareVersions, canonicalRecipe, periods, verifyRecipe } from '../core/recipe-engine'
import { TabQueue } from '../core/tab-queue'
import type { BackgroundPage } from '../core/cdp-client'
import { PageObserver } from '../core/observer'
import { assertNavigation } from '../core/read-only-enforcer'
export * from '../contracts'
export { canonicalRecipe, validateRecipe, verifyRecipe } from '../core/recipe-engine'

export const browserAgentCapabilities = Object.freeze({ preserveCurrentPage: true } as const)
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
  private background?: { page: BackgroundPage; observer: PageObserver }
  private attention?: PageObserver
  private inspecting?: AbortController
  private transition: Promise<void> = Promise.resolve()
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
    void this.check(false).catch(() => {}).finally(() => { this.checking = false })
  }
  private blocked = (page: PageObserver, state: 'captcha_required' | 'unauthenticated') => {
    if (!this.active || (page !== this.observer && page !== this.background?.observer)) return
    this.inspecting?.abort(new AgentError(state))
    void this.update(state, page).catch(() => {})
  }
  private update(state: BrowserAuthState, page?: PageObserver) {
    this.transition = this.transition.catch(() => {}).then(() => this.applyState(state, page))
    return this.transition
  }
  private async applyState(state: BrowserAuthState, page?: PageObserver) {
    const extensionConnected = !!this.runtime?.extensionConnected()
    const attention = state === 'logged_in' ? undefined : page
    if (!this.active || (this.auth === state && this.attention === attention && this.extensionConnected === extensionConnected)) return
    const changed = this.auth !== state || this.attention !== attention
    this.attention = attention
    this.extensionConnected = extensionConnected
    this.auth = state
    if (state !== 'logged_in') {
      for (const watcher of this.watchers) watcher.pause(state)
    }
    if (changed && (state === 'unauthenticated' || state === 'captcha_required')) {
      await (this.attention ?? this.observer)?.focus().catch(() => {})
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
    await this.transition.catch(() => {})
    let state: BrowserAuthState
    let blocked: PageObserver | undefined
    if (this.runtime?.online() && this.observer) {
      const pages = [this.observer]
      if (this.background) pages.push(this.background.observer)
      const statuses = await Promise.all(pages.map(async page => ({
        page, state: await page.check().then(s => s.state).catch(() => 'unauthenticated' as const)
      })))
      const denied = statuses.find(s => s.state === 'captcha_required') ?? statuses.find(s => s.state !== 'logged_in')
      state = denied?.state ?? 'logged_in'
      blocked = denied?.page
    } else if (!await findBrowser(this.options)) state = 'browser_missing'
    else state = (await this.profiles.owner(this.id))?.cached ? 'offline_cached' : 'unauthenticated'
    await this.update(state, blocked)
    return state
  }
  check(explicit = true) {
    return this.run(async () => {
      if (this.background?.page.detached()) {
        if (!explicit) {
          await this.update('unauthenticated', this.background.observer)
          return 'unauthenticated' as const
        }
        await this.closeBackground()
      }
      return this.refresh()
    })
  }
  private async closeBackground() {
    const previous = this.background
    if (!previous) return
    this.background = undefined
    try { await previous.page.closeTab() }
    catch (error) {
      // A target that is still alive must retain its interceptor until browser shutdown.
      this.background = previous
      throw error
    }
    if (this.attention === previous.observer) this.attention = undefined
    await previous.observer.stop(true)
  }
  private async backgroundTab(signal: AbortSignal) {
    if (!this.runtime?.online()) throw new AgentError('SESSION_OFFLINE')
    if (this.background) return { observer: this.background.observer, fresh: false }
    signal.throwIfAborted()
    const page = await this.runtime.openBackgroundPage()
    const observer = new PageObserver(page, this.recipe, this.notify, this.blocked)
    this.background = { page, observer }
    try {
      signal.throwIfAborted()
      await observer.init()
      signal.throwIfAborted()
      return { observer, fresh: true }
    } catch (error) {
      await this.closeBackground()
      throw error
    }
  }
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
        this.observer = new PageObserver(this.runtime.page, this.recipe, this.notify, this.blocked)
        try { await this.observer.init() }
        catch (error) { await this.cleanup(); throw error }
      }
      if (this.attention && this.attention === this.background?.observer) {
        await this.attention.focus().catch(() => {})
        return this.snapshot(await this.refresh())
      }
      if (url && this.auth !== 'captcha_required') await this.observer!.navigate(url, signal)
      return this.snapshot(await this.refresh())
    })
  }
  focus() {
    if (!this.runtime?.online() || !this.observer) return Promise.reject(new AgentError('SESSION_OFFLINE'))
    return (this.attention ?? this.observer).focus()
  }
  async replace(next: SignedSiteCollectorRecipe) {
    this.scope.abort(new AgentError('RECIPE_CHANGED'))
    this.scope = new AbortController()
    const prior = this.recipe
    this.recipe = next
    await this.run(async () => {
      if (!this.runtime?.online()) return
      if ([...prior.allowedDomains].sort().join() !== [...next.allowedDomains].sort().join()) {
        await this.cleanup()
        await this.refresh()
        return
      }
      if (this.background && this.attention === this.background.observer && !this.background.page.detached()) {
        // Updating a recipe must not discard a pending human verification.
        this.background.observer.replaceRecipe(next)
      } else await this.closeBackground()
      // Keep the live request interceptor and isolated DOM signal attached throughout the swap.
      this.observer?.replaceRecipe(next)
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
      const interrupt = this.inspecting = new AbortController()
      const operation = AbortSignal.any([signal, interrupt.signal])
      try {
        const result = await action(this.observer, operation)
        operation.throwIfAborted()
        // A second tab can lose its grant while the selected collector is settling.
        const final = await this.refresh()
        operation.throwIfAborted()
        if (final !== 'logged_in') throw new AgentError(final)
        return result
      } catch (error) {
        if (!signal.aborted) await this.refresh()
        interrupt.signal.throwIfAborted()
        throw error
      } finally { this.inspecting = undefined }
    }, parent)
  }
  collect(key: string, params: CollectionParams, signal?: AbortSignal) {
    const { period, wantFrame, preserveCurrentPage } = params
    if ((period !== undefined && !periods.includes(period)) || (wantFrame !== undefined && typeof wantFrame !== 'boolean') ||
      (preserveCurrentPage !== undefined && typeof preserveCurrentPage !== 'boolean')) {
      return Promise.reject(new AgentError('INVALID_PARAMETERS'))
    }
    return this.inspect(async (primary, scope) => {
      if (!Object.hasOwn(this.recipe.collectors, key)) throw new AgentError('COLLECTOR_MISSING')
      const collector = this.recipe.collectors[key]
      const destination = (period && collector.periodUrls?.[period]) ?? collector.entryUrl
      if (!preserveCurrentPage || !destination) return primary.collect(this.id, key, { period, wantFrame }, scope, this.emit)
      if (period && period !== 'realtime' && !collector.periodUrls?.[period] && !collector.readOnlyFilterNav?.[period]) {
        throw new AgentError('PERIOD_UNSUPPORTED')
      }
      if (wantFrame && collector.strategy !== 'network_and_dom_and_video') throw new AgentError('FRAME_DENIED')
      const { observer, fresh } = await this.backgroundTab(scope)
      try {
        return await observer.collect(this.id, key, { period, wantFrame }, scope, this.emit, fresh)
      } catch (error) {
        // An aborted blank target must not poison the next attempt. A challenge stays open for its owner.
        if (fresh && scope.aborted && !this.inspecting?.signal.aborted) await this.closeBackground()
        throw error
      }
    }, signal)
  }
  samples() {
    return this.inspect(async primary => {
      const result = await primary.networkCaptureSample()
      if (this.background) result.push(...await this.background.observer.networkCaptureSample())
      return result
    })
  }
  watch(config: WatcherConfig, callback: (event: WatcherEvent) => void) {
    const { intervalMs, collectorKey, period, wantFrame, preserveCurrentPage } = config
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
        const result = await this.collect(collectorKey, { period, wantFrame, preserveCurrentPage }, controller.signal)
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
    await this.transition.catch(() => {})
    await this.closeBackground().catch(() => {})
    this.attention = undefined
    const observer = this.observer
    this.observer = undefined
    await this.runtime?.close()
    await observer?.stop(true)
    this.background = undefined
    this.runtime = undefined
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
    async networkCaptureSample(id) { return session(id).samples() },
    async dispose() {
      disposed = true
      recipes.clear()
      await Promise.all([...sessions.keys()].map(id => exclusive([id], () => stop(id))))
      await Promise.all(busy.values())
    }
  }
}
export { destroyProfile } from '../core/profile-manager'
