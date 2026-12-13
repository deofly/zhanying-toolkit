import { setTimeout as delay } from 'node:timers/promises'
import {
  AgentError, type AgentEvent, type BrowserAuthState, type CollectionParams,
  type SiteCollectorRecipe, type NormalizedCollectionResult
} from '../contracts'
import { type PageProtocol } from './cdp-client'
import { installChangeSignal, readPage, type DocumentData } from './dom'
import { extract } from './extraction'
import { PassiveNetwork } from './network'
import { assertNavigation, classifyAuth, cleanText, patternMatch } from './read-only-enforcer'
import { chooseRegion, compareFrames, hashFrame, screenshotArgs, type Rect } from './vision-capture'

type AXNode = { nodeId: string; parentId?: string; ignored: boolean; role?: { value?: string }; name?: { value?: string } }

export class PageObserver {
  private readonly network: PassiveNetwork
  private readonly detach: () => void
  private readonly previous = new Map<string, { messages: Set<string>; hash?: bigint }>()
  private removeSignal?: () => Promise<void>
  private generation = 0
  private denied = false
  private closing = false
  private navigating = false
  private probing = false
  private probePending = false
  private trusted = false
  constructor(private readonly page: PageProtocol, private recipe: SiteCollectorRecipe,
    private readonly notify: () => void,
    private readonly onBlocked?: (page: PageObserver, state: 'captcha_required' | 'unauthenticated') => void) {
    this.network = new PassiveNetwork(page, recipe, () => {
      this.denied = true
      this.onBlocked?.(this, 'unauthenticated')
      notify()
    }, expired => {
      if (expired) {
        this.trusted = false
        this.onBlocked?.(this, 'unauthenticated')
      }
      notify()
    })
    this.detach = page.listen((method, params) => {
      this.network.handle(method, params)
      if (method === 'Runtime.bindingCalled' && params.name === '__zhanyingChanged' && params.payload === 'changed') {
        void this.probe()
        notify()
      }
      const mainFrame = method === 'Page.frameNavigated' && !(params.frame as { parentId?: string } | undefined)?.parentId
      if (mainFrame || method === 'Page.navigatedWithinDocument' || method === 'Inspector.detached') {
        this.generation++
        if (method === 'Page.navigatedWithinDocument') this.network.clear()
        if (method === 'Inspector.detached') this.onBlocked?.(this, 'unauthenticated')
        else void this.probe()
        notify()
      }
      if (method === 'Page.loadEventFired' || method === 'Page.domContentEventFired' || method === 'Page.javascriptDialogOpening') notify()
    })
  }
  /** A safety probe may interrupt a queued/settling observation, but never navigates or collects fields. */
  private async probe() {
    if (!this.onBlocked || !this.trusted || this.navigating || this.closing) return
    if (this.probing) {
      this.probePending = true
      return
    }
    const generation = this.generation
    this.probing = true
    try {
      const data = await readPage(this.page, this.recipe.allowedDomains, { auth: this.recipe.authDetection })
        .catch(() => undefined)
      if (generation !== this.generation || this.navigating || this.closing || !this.trusted) return
      if (data && !data.probe.ready) return
      const state = data ? this.classify(data) : 'unauthenticated'
      if (state === 'captcha_required' || state === 'unauthenticated') {
        this.trusted = false
        this.onBlocked(this, state)
      }
    } finally {
      this.probing = false
      if (this.probePending) {
        this.probePending = false
        void this.probe()
      }
    }
  }
  async init() {
    await this.network.init()
    this.removeSignal = await installChangeSignal(this.page, this.recipe.allowedDomains)
  }
  replaceRecipe(next: SiteCollectorRecipe) {
    // Only called from the session queue with the same set of trusted origins and a verified recipe.
    this.generation++
    this.previous.clear()
    this.network.replaceRecipe(next)
    this.recipe = next
  }
  async stop(detached = false) {
    this.closing = true
    this.generation++
    this.detach()
    this.previous.clear()
    if (detached) { this.network.clear(); return }
    await this.removeSignal?.()
    await this.network.manual()
  }
  async focus() { await this.page.call('Page.bringToFront') }
  private classify(data: DocumentData): BrowserAuthState {
    if (!data.probe.ready || this.denied || this.closing) return 'unauthenticated'
    const state = classifyAuth({ ...data.probe, httpStatus: this.network.httpStatus }, this.recipe.authDetection, this.recipe.allowedDomains)
    return state === 'logged_in' && this.network.authorizationExpired ? 'unauthenticated' : state
  }
  async check() {
    let data: DocumentData | undefined
    try {
      data = await readPage(this.page, this.recipe.allowedDomains, { auth: this.recipe.authDetection })
    } catch { /* Any unreadable or detached page fails closed. */ }
    const state = data ? this.classify(data) : 'unauthenticated'
    this.trusted = state === 'logged_in'
    if (state !== 'logged_in') {
      this.previous.clear()
      // No automated actions until the person has finished signing in.
      await this.network.manual()
    } else await this.network.arm()
    return { state, url: data?.probe.url }
  }
  async navigate(url: string, signal: AbortSignal) {
    this.navigating = true
    this.trusted = false
    try { await this.openUrl(url, signal) } finally { this.navigating = false }
  }
  private async openUrl(url: string, signal: AbortSignal) {
    assertNavigation(url, this.recipe.allowedDomains)
    signal.throwIfAborted()
    await this.network.arm()
    signal.throwIfAborted()
    const { errorText, loaderId } = await this.page.call<{ errorText?: string; loaderId?: string }>('Page.navigate', { url })
    if (errorText) {
      this.network.clear()
      throw new AgentError('NAVIGATION_FAILED')
    }
    const deadline = performance.now() + 15_000
    while (performance.now() < deadline) {
      signal.throwIfAborted()
      const { frameTree } = await this.page.call<{ frameTree: { frame: { loaderId: string; unreachableUrl?: string } } }>('Page.getFrameTree')
      if (frameTree.frame.unreachableUrl) return
      if (!loaderId || frameTree.frame.loaderId === loaderId) {
        const doc = await readPage(this.page, this.recipe.allowedDomains, { auth: this.recipe.authDetection })
          .catch(() => undefined)
        if (doc?.probe.ready) return
      }
      await delay(80, undefined, { signal })
    }
    throw new AgentError('NAVIGATION_TIMEOUT')
  }
  private async authorized() {
    const status = await this.check()
    if (status.state !== 'logged_in') throw new AgentError(status.state)
    return status.url
  }
  private async ax() {
    const { nodes } = await this.page.call<{ nodes: AXNode[] }>('Accessibility.getFullAXTree')
    return nodes.slice(0, 4096).filter(n => !n.ignored && n.role && n.role.value !== 'textbox')
  }
  async accessibilitySnapshot() {
    await this.authorized()
    const generation = this.generation
    const nodes = await this.ax()
    const levels = new Map<string, number>()
    const summary = nodes.map(n => {
      const depth = n.parentId ? (levels.get(n.parentId) ?? 0) + 1 : 0
      levels.set(n.nodeId, depth)
      return { role: n.role!.value ?? '', depth }
    })
    await this.authorized()
    if (generation !== this.generation) throw new AgentError('PAGE_CHANGED')
    return summary
  }
  async networkCaptureSample() { await this.authorized(); return this.network.sample() }
  async collect(sessionId: string, key: string, params: CollectionParams, signal: AbortSignal,
    emit: (e: AgentEvent) => void, newTarget = false): Promise<NormalizedCollectionResult> {
    const { collectors, observation, authDetection, readOnlySandboxScript } = this.recipe
    if (!Object.hasOwn(collectors, key)) throw new AgentError('COLLECTOR_MISSING')
    const c = collectors[key]
    const period = params.period
    const periodUrl = period && c.periodUrls?.[period]
    const panel = period && c.readOnlyFilterNav?.[period]
    if (period && period !== 'realtime' && !periodUrl && !panel) throw new AgentError('PERIOD_UNSUPPORTED')
    if (params.wantFrame && c.strategy !== 'network_and_dom_and_video') throw new AgentError('FRAME_DENIED')
    const url = periodUrl ?? c.entryUrl
    if (newTarget && !url) throw new AgentError('SIGNED_DESTINATION_REQUIRED')
    const before = newTarget ? undefined : await this.authorized()
    signal.throwIfAborted()
    if (url && (url !== before || c.refreshOnCollect)) {
      await this.navigate(url, signal)
      await this.authorized()
    }
    if (c.settleMs) await delay(c.settleMs, undefined, { signal })
    await this.authorized()
    signal.throwIfAborted()
    const generation = this.generation
    if (panel && period) emit({ type: 'filter.navigation', sessionId, collectorKey: key, period })
    const data = await readPage(this.page, this.recipe.allowedDomains, {
      auth: authDetection, collector: {
        videoSelector: c.videoSelector, safeRegionSelector: c.safeRegionSelector,
        danmakuDomSelectors: c.danmakuDomSelectors, domFallback: c.domFallback, readOnlyFilterNav: c.readOnlyFilterNav
      },
      scriptSelectors: readOnlySandboxScript?.enabled ? readOnlySandboxScript.selectors : [], period
    })
    const state = this.classify(data)
    if (state !== 'logged_in') throw new AgentError(state)
    const network = await this.network.take(key)
    // A hidden panel corresponds to a different period. Do not mix in active-panel responses or AX text.
    const fields = panel ? {} : network.fields
    const needsAX = !panel && Object.keys(c.domFallback?.metricsRegexMap ?? {}).some(name => !(name in fields))
    const accessibility = needsAX ? await this.ax().then(nodes => nodes.map(node => node.name?.value).join('\n').slice(0, 256 * 1024))
      .catch(() => undefined) : undefined
    const projection = await extract(c, fields, { ...data, accessibility }, observation.minSuccessRate, readOnlySandboxScript)
    signal.throwIfAborted()
    const previous = this.previous.get(key)
    const messages = new Set([...(panel ? [] : network.danmaku), ...data.danmaku.map(cleanText)])
    const newDanmaku = [...messages].filter(text => !previous?.messages.has(text))
    const result: NormalizedCollectionResult = {
      platform: this.recipe.platform, recipeId: this.recipe.recipeId, version: this.recipe.version, collectorKey: key,
      collectedAt: new Date().toISOString(), ...projection, newDanmaku,
      offline: Boolean(c.offlineTextRegex && patternMatch(c.offlineTextRegex, data.text))
    }
    let hash = previous?.hash
    if (c.strategy === 'network_and_dom_and_video' && observation.vision) {
      const policy = observation.vision
      const region = chooseRegion(data.videos.map(v => v.rect).filter((r): r is Rect => !!r), policy, data.safe)
      if (region) result.videoPaused = data.videos.find(v => v.rect === region)?.paused
      if (params.wantFrame && region) {
        if (generation !== this.generation) throw new AgentError('PAGE_CHANGED')
        const { data: frame } = await this.page.call<{data: string}>('Page.captureScreenshot', screenshotArgs(region, policy, data.pixelRatio))
        hash = hashFrame(frame, policy)
        Object.assign(result, compareFrames(previous?.hash, hash, policy.diffThreshold), { frameBase64: frame })
      } else if (params.wantFrame) result.diagnostics.code ??= 'VIDEO_REGION_UNAVAILABLE'
    }
    await this.authorized()
    signal.throwIfAborted()
    if (generation !== this.generation) throw new AgentError('PAGE_CHANGED')
    this.previous.set(key, { messages, hash })
    return result
  }
}
