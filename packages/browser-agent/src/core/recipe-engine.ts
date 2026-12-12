import { createPublicKey, verify } from 'node:crypto'
import { RE2JS } from 're2js'
import {
  AgentError, type Collector, type SiteCollectorRecipe, type SignedSiteCollectorRecipe
} from '../contracts'
import { assertNavigation, isSafeField, validDomain } from './read-only-enforcer'

const semver = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/
const identifier = /^[a-zA-Z0-9_-][\w.-]{0,100}$/
export const periods = ['realtime', '1d', '7d', '30d'] as const
export function compareVersions(a: string, b: string) {
  if (!semver.test(a) || !semver.test(b)) throw new AgentError('INVALID_VERSION')
  const diff = a.split('.').map((v, i) => Number(v) - Number(b.split('.')[i]))
  return diff.find(value => value !== 0) ?? 0
}
function ensure(condition: unknown, code = 'INVALID_RECIPE'): asserts condition {
  if (!condition) throw new AgentError(code)
}
function record(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
}
function nonempty(input: unknown): input is string {
  return typeof input === 'string' && !!input.trim() && input.length <= 2048
}
function positive(value: number) {
  return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647
}
function pattern(source: unknown) {
  ensure(nonempty(source), 'INVALID_PATTERN')
  try { RE2JS.compile(source) } catch { throw new AgentError('INVALID_PATTERN') }
}
function list(input: unknown, check: (item: string) => unknown) {
  ensure(Array.isArray(input) && input.every(item => nonempty(item) && check(item) !== false))
}
export function pathParts(path: string) {
  ensure(nonempty(path) && /^\$(?:\.[a-zA-Z_][\w-]*|\[\d{1,7}\])+$/.test(path), 'INVALID_JSON_PATH')
  const parts = path.slice(2).replace(/\[/g, '.').replace(/\]/g, '').split('.')
  ensure(parts.every(part => isSafeField(part) || /^\d+$/.test(part)), 'PRIVATE_FIELD_DENIED')
  return parts
}
function validateCollector(collector: Collector, recipe: SiteCollectorRecipe) {
  ensure(record(collector) && ['network_first_dom_fallback', 'network_and_dom_and_video'].includes(collector.strategy))
  if (collector.strategy === 'network_and_dom_and_video') ensure(recipe.observation.vision, 'VISION_POLICY_REQUIRED')
  if (collector.entryUrl !== undefined) assertNavigation(collector.entryUrl, recipe.allowedDomains)
  if (collector.refreshOnCollect !== undefined) {
    ensure(typeof collector.refreshOnCollect === 'boolean' && (!collector.refreshOnCollect || collector.entryUrl))
  }
  if (collector.settleMs !== undefined) ensure(positive(collector.settleMs))
  if (collector.periodUrls !== undefined) {
    ensure(record(collector.periodUrls))
    for (const [period, url] of Object.entries(collector.periodUrls)) {
      ensure(periods.some(p => p === period) && nonempty(url))
      assertNavigation(url, recipe.allowedDomains)
    }
  }
  if (collector.readOnlyFilterNav !== undefined) {
    ensure(record(collector.readOnlyFilterNav))
    for (const [period, rule] of Object.entries(collector.readOnlyFilterNav)) {
      ensure(periods.some(p => p === period) && !Object.hasOwn(collector.periodUrls ?? {}, period))
      ensure(record(rule) && nonempty(rule.selector) && nonempty(rule.label))
    }
  }
  if (collector.networkMatchers !== undefined) {
    ensure(Array.isArray(collector.networkMatchers))
    for (const matcher of collector.networkMatchers) {
      ensure(record(matcher) && (matcher.method === 'GET' || matcher.method === 'WS') && record(matcher.jsonMappings))
      pattern(matcher.urlPattern)
      for (const [key, path] of Object.entries(matcher.jsonMappings)) {
        ensure(isSafeField(key) && nonempty(path), 'PRIVATE_FIELD_DENIED')
        pathParts(path)
      }
    }
  }
  if (collector.domFallback !== undefined) ensure(record(collector.domFallback))
  for (const map of [collector.domFallback?.metricsRegexMap, collector.domFallback?.selectors]) {
    if (map === undefined) continue
    ensure(record(map))
    for (const [key, value] of Object.entries(map)) {
      ensure(isSafeField(key) && nonempty(value))
      if (map === collector.domFallback?.metricsRegexMap) pattern(value)
    }
  }
  for (const selector of [collector.videoSelector, collector.safeRegionSelector]) {
    if (selector !== undefined) ensure(nonempty(selector))
  }
  if (collector.expectedFields !== undefined) {
    list(collector.expectedFields, isSafeField)
    ensure(collector.expectedFields.length > 0, 'EXPECTED_FIELDS_REQUIRED')
  }
  if (collector.danmakuDomSelectors !== undefined) list(collector.danmakuDomSelectors, nonempty)
  if (collector.danmakuJsonPath !== undefined) pathParts(collector.danmakuJsonPath)
  if (collector.danmakuNetworkPattern !== undefined) pattern(collector.danmakuNetworkPattern)
  if (collector.offlineTextRegex !== undefined) pattern(collector.offlineTextRegex)
}
/** Validate and clone into an inert JSON-only object. No scripts are run by validation. */
export function validateRecipe(input: unknown): SiteCollectorRecipe {
  ensure(record(input))
  const encoded = JSON.stringify(input)
  ensure(encoded.length <= 512 * 1024, 'RECIPE_TOO_LARGE')
  const recipe: SiteCollectorRecipe = JSON.parse(encoded)
  ensure(nonempty(recipe.recipeId) && identifier.test(recipe.recipeId) && nonempty(recipe.platform) && identifier.test(recipe.platform))
  ensure(nonempty(recipe.version) && semver.test(recipe.version) && nonempty(recipe.minAgentVersion) && semver.test(recipe.minAgentVersion))
  list(recipe.allowedDomains, validDomain)
  ensure(recipe.allowedDomains.length, 'DOMAIN_REQUIRED')
  const auth = recipe.authDetection
  ensure(record(auth))
  if (auth.startUrl !== undefined) assertNavigation(auth.startUrl, recipe.allowedDomains)
  list(auth.loginUrlPatterns, pattern)
  list(auth.authenticatedUrlPatterns, pattern)
  ensure(auth.authenticatedUrlPatterns.length && !auth.authenticatedUrlPatterns.some(p => RE2JS.compile(p).matcher('').find()))
  if (auth.loginTextRegex !== undefined) pattern(auth.loginTextRegex)
  if (auth.captchaTextRegex !== undefined) pattern(auth.captchaTextRegex)
  if (auth.captchaSelectors !== undefined) list(auth.captchaSelectors, nonempty)
  if (auth.loginSelectors !== undefined) list(auth.loginSelectors, nonempty)
  if (recipe.host !== undefined) {
    ensure(record(recipe.host))
    if (recipe.host.minIntervalMs !== undefined) ensure(positive(recipe.host.minIntervalMs), 'INTERVAL_REQUIRED')
  }
  const policy = recipe.observation
  ensure(record(policy) && Number.isFinite(policy.minSuccessRate) && policy.minSuccessRate >= 0 && policy.minSuccessRate <= 1, 'HEALTH_POLICY_REQUIRED')
  if (policy.vision !== undefined) {
    const v = policy.vision
    ensure(record(v) && positive(v.minWidth) && positive(v.minHeight) && positive(v.maxWidth) && v.maxWidth <= 840
      && positive(v.jpegQuality) && v.jpegQuality <= 100 && Number.isInteger(v.diffThreshold)
      && v.diffThreshold >= 0 && v.diffThreshold <= 64, 'INVALID_VISION_POLICY')
  }
  ensure(record(recipe.collectors) && Object.keys(recipe.collectors).length, 'COLLECTOR_REQUIRED')
  for (const [key, collector] of Object.entries(recipe.collectors)) {
    ensure(identifier.test(key) && !['constructor', '__proto__', 'prototype'].includes(key))
    validateCollector(collector, recipe)
  }
  const script = recipe.readOnlySandboxScript
  if (script !== undefined) {
    ensure(record(script) && typeof script.enabled === 'boolean' && typeof script.code === 'string')
    ensure(nonempty(script.entry) && /^[a-zA-Z_]\w*$/.test(script.entry))
    ensure(positive(script.maxExecutionMs) && script.maxExecutionMs <= 800, 'SCRIPT_BUDGET_DENIED')
    if (script.selectors !== undefined) list(script.selectors, nonempty)
    if (script.enabled) {
      ensure(script.code.trim() && script.outputFields?.length, 'SCRIPT_OUTPUT_FIELDS_REQUIRED')
      list(script.outputFields, isSafeField)
    }
  }
  return recipe
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (record(value)) return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
  return JSON.stringify(value)
}
export function canonicalRecipe(input: SiteCollectorRecipe) {
  const { signature: _, ...payload } = JSON.parse(JSON.stringify(input))
  return canonical(payload)
}
function freeze(value: unknown) {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
}
export function verifyRecipe(input: unknown, pins: Readonly<Record<string, string>>, agentVersion: string) {
  ensure(record(input), 'SIGNATURE_REQUIRED')
  const encoded = JSON.stringify(input)
  ensure(encoded.length <= 512 * 1024, 'RECIPE_TOO_LARGE')
  const recipe: SignedSiteCollectorRecipe = JSON.parse(encoded)
  const signature = recipe.signature
  ensure(record(signature) && signature.alg === 'Ed25519' && nonempty(signature.keyId)
    && Object.hasOwn(pins, signature.keyId) && nonempty(signature.sig), 'SIGNATURE_REQUIRED')
  try {
    const key = createPublicKey(pins[signature.keyId])
    const bytes = Buffer.from(signature.sig, 'base64')
    ensure(key.asymmetricKeyType === 'ed25519' && bytes.length === 64 && bytes.toString('base64') === signature.sig &&
      verify(null, Buffer.from(canonicalRecipe(recipe)), key, bytes), 'INVALID_SIGNATURE')
  } catch { throw new AgentError('INVALID_SIGNATURE') }
  validateRecipe(recipe)
  ensure(compareVersions(recipe.minAgentVersion, agentVersion) <= 0, 'UPGRADE_REQUIRED')
  freeze(recipe)
  return recipe
}
