export type BrowserAuthState = 'logged_in' | 'captcha_required' | 'unauthenticated' | 'offline_cached' | 'browser_missing'
export type Period = 'realtime' | '1d' | '7d' | '30d'
export interface SessionState {
  sessionId: string
  platform: string
  authState: BrowserAuthState
  extensionConnected?: boolean
}
export interface AuthDetection {
  startUrl?: string
  loginUrlPatterns: string[]
  authenticatedUrlPatterns: string[]
  loginSelectors?: string[]
  /** Additional signed, site-specific login messages (RE2 syntax). */
  loginTextRegex?: string
  captchaSelectors?: string[]
  captchaTextRegex?: string
}
export interface NetworkMatcher {
  /** Passive capture only. Never replay a request. */
  method: 'GET' | 'WS'
  urlPattern: string
  jsonMappings: Record<string, string>
}
export interface Collector {
  strategy: 'network_first_dom_fallback' | 'network_and_dom_and_video'
  entryUrl?: string
  refreshOnCollect?: boolean
  periodUrls?: Partial<Record<Period, string>>
  networkMatchers?: NetworkMatcher[]
  domFallback?: {
    metricsRegexMap?: Record<string, string>
    selectors?: Record<string, string>
  }
  videoSelector?: string
  safeRegionSelector?: string
  danmakuNetworkPattern?: string
  danmakuJsonPath?: string
  danmakuDomSelectors?: string[]
  offlineTextRegex?: string
  /** Select an already-rendered period panel. No clicks or requests are synthesized. */
  readOnlyFilterNav?: Partial<Record<Period, { selector: string; label: string }>>
  /** When provided, only these keys contribute to the extraction health check. */
  expectedFields?: string[]
  settleMs?: number
}
export interface ReadOnlySandboxScript {
  enabled: boolean
  entry: string
  code: string
  maxExecutionMs: number
  selectors?: string[]
  outputFields?: string[]
}
export interface VisionPolicy {
  minWidth: number
  minHeight: number
  maxWidth: number
  jpegQuality: number
  diffThreshold: number
}
export interface SiteCollectorRecipe {
  observation: { minSuccessRate: number; vision?: VisionPolicy }
  recipeId: string
  platform: string
  version: string
  minAgentVersion: string
  allowedDomains: string[]
  authDetection: AuthDetection
  collectors: Record<string, Collector>
  readOnlySandboxScript?: ReadOnlySandboxScript
  host?: { minIntervalMs?: number; [key: string]: unknown }
}
export interface SignedSiteCollectorRecipe extends SiteCollectorRecipe {
  signature: { alg: 'Ed25519'; keyId: string; sig: string }
}

export type Fields = Record<string, string | number | boolean | null>
export interface NormalizedCollectionResult {
  platform: string
  recipeId: string
  version: string
  collectorKey: string
  collectedAt: string
  fields: Fields
  sources: Record<string, 'network' | 'dom' | 'accessibility' | 'sandbox'>
  newDanmaku: string[]
  frameBase64?: string
  frameChanged?: boolean
  frameDiffScore?: number
  /** Explicit end signal. False means no confirmation, not proof the stream is live. */
  offline: boolean
  videoPaused?: boolean
  audioChunkRef?: string
  audioTranscriptWindow?: {
    windowSeconds: number
    segments: Array<{ ts: string; text: string; speaker?: 'anchor' | 'assistant' }>
    source: 'tab_audio_asr'
  }
  diagnostics: { successRate: number; missingFields: string[]; code?: string }
}
export type AgentEvent =
  | (SessionState & { type: 'session.captcha_required' | 'session.auth_required' | 'session.auth_changed' })
  | { type: 'recipe.rejected'; platform: string; code: string }
  | { type: 'filter.navigation'; sessionId: string; collectorKey: string; period: Period }
export interface AgentOptions {
  dataRoot: string
  /** Immutable PEM trust pins supplied by the host, never by the recipe. */
  publicKeys: Readonly<Record<string, string>>
  minIntervalMs: number
  executablePath?: string
  /** Verify an already installed managed executable. Must not download or launch a browser. */
  resolveCachedBrowser?: () => Promise<string | undefined>
  /** Host-managed, pinned Chrome for Testing executable. */
  resolveBundledBrowser?: () => Promise<string | undefined>
  onEvent?: (event: AgentEvent) => void
}
export interface CollectionParams {
  period?: Period
  wantFrame?: boolean
  /** Keep the current page intact. A collector with a signed destination uses a guarded background tab. */
  preserveCurrentPage?: boolean
}
export interface WatcherConfig extends CollectionParams { collectorKey: string; intervalMs: number }
export type WatcherEvent =
  | { type: 'snapshot'; result: NormalizedCollectionResult }
  | { type: 'paused' | 'error'; code: string }
export interface WatcherHandle { stop(): void }
export interface BrowserAgentPlugin {
  loadSignedRecipe(recipe: SignedSiteCollectorRecipe): Promise<{ ok: boolean; version: string }>
  ensureSession(sessionId: string, opts: { platform: string; openUrl?: string }): Promise<SessionState>
  focusWindow(sessionId: string): Promise<void>
  getAuthState(sessionId: string): Promise<BrowserAuthState>
  promoteSession(draftId: string, targetSessionId: string): Promise<void>
  destroySession(sessionId: string): Promise<void>
  closeSession(sessionId: string): Promise<void>
  collectOnce(sessionId: string, collectorKey: string, params?: CollectionParams, signal?: AbortSignal): Promise<NormalizedCollectionResult>
  startWatcher(sessionId: string, config: WatcherConfig, onEvent: (event: WatcherEvent) => void): Promise<WatcherHandle>
  accessibilitySnapshot(sessionId: string): Promise<Array<{ role: string; depth: number }>>
  networkCaptureSample(sessionId: string): Promise<Array<{ method: 'GET' | 'WS'; keys: string[] }>>
  dispose(): Promise<void>
}

export class AgentError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'AgentError'
  }
}
