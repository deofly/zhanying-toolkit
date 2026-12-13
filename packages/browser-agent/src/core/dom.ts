import { type AuthDetection, type Collector, type Period, AgentError } from '../contracts'
import { type PageProtocol } from './cdp-client'
import { allowedUrl } from './read-only-enforcer'
import { type Rect } from './vision-capture'

export interface PageReaderOptions {
  auth: AuthDetection
  collector?: Pick<Collector, 'videoSelector' | 'safeRegionSelector' | 'danmakuDomSelectors' | 'domFallback' | 'readOnlyFilterNav'>
  scriptSelectors?: string[]
  period?: Period
}
/** Serialized into a fresh isolated Chromium world. Keep all executable code static. */
function readDocument({ auth, collector, scriptSelectors, period }: PageReaderOptions) {
  function visible(el: Element) {
    const rect = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    return rect.height > 0 && rect.width > 0 && style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
  }
  function present(selectors: string[]) {
    return selectors.some(s => Array.from(document.querySelectorAll(s)).some(visible))
  }
  const pageText = document.body?.innerText.slice(0, 256 * 1024) ?? ''
  const probe = {
    url: location.href, text: pageText,
    captcha: present(['iframe[src*="captcha" i]', '[id*="captcha" i]', 'input[autocomplete="one-time-code"]', ...(auth.captchaSelectors ?? [])]),
    login: present(['input[type="password"]', '[class*="login-qrcode" i]', '[id*="login-qrcode" i]', ...(auth.loginSelectors ?? [])]),
    errorPage: Boolean(document.querySelector('#main-frame-error,#error-page')),
    ready: document.readyState !== 'loading' && !!document.body
  }
  let root: Document | HTMLElement = document
  const rule = period && collector?.readOnlyFilterNav?.[period]
  if (rule) {
    const tabs = document.querySelectorAll(rule.selector)
    const tab = tabs[0]
    // Select a preloaded panel, never dispatch page handlers (even a harmless-looking tab could submit a form).
    if (tabs.length !== 1 || !tab.matches('[role="tab"]') || !visible(tab)
      || tab.textContent?.trim() !== rule.label || !tab.closest('[role="tablist"]')
      || tab.closest('a,form,button[type="submit"],[onclick],[contenteditable],[class*="price" i],[class*="edit" i]')) {
      throw Error('FILTER_DENIED')
    }
    const panel = document.getElementById(tab.getAttribute('aria-controls') ?? '')
    if (!panel || !panel.matches('[role="tabpanel"]') || panel.querySelector('form,input,textarea,[contenteditable]')) {
      throw Error('FILTER_DENIED')
    }
    root = panel
  }
  const values: Record<string, string[]> = Object.create(null)
  function read(selector: string) {
    return Array.from(root.querySelectorAll(selector)).slice(0, 256)
      .filter(el => !el.closest('script,style,noscript,input,textarea,form,[contenteditable]') && (root !== document || visible(el)))
      .map(el => (el as HTMLElement).innerText?.trim().slice(0, 2048) ?? '').filter(Boolean)
  }
  for (const key of [...Object.values(collector?.domFallback?.selectors ?? {}), ...(scriptSelectors ?? [])]) {
    values[key] = read(key)
  }
  function region(el: Element): Rect | undefined {
    if (!visible(el)) return
    const r = el.getBoundingClientRect()
    const x = Math.max(0, r.x), y = Math.max(0, r.y)
    const width = Math.min(innerWidth, r.right) - x
    const height = Math.min(innerHeight, r.bottom) - y
    if (width <= 0 || height <= 0) return
    // Fail closed if editable content intersects the crop.
    for (const input of document.querySelectorAll('input,textarea,form,[contenteditable],iframe')) {
      const b = input.getBoundingClientRect()
      if (visible(input) && b.right > x && b.left < x + width && b.top < y + height && b.bottom > y) return
    }
    return { x: x + scrollX, y: y + scrollY, width, height }
  }
  const videos = Array.from(root.querySelectorAll(collector?.videoSelector ?? 'video'))
    .filter((v): v is HTMLVideoElement => v instanceof HTMLVideoElement)
    .map(v => ({ rect: region(v), paused: v.paused || v.readyState < HTMLMediaElement.HAVE_CURRENT_DATA }))
  const safe = collector?.safeRegionSelector ? root.querySelector(collector.safeRegionSelector) : null
  return {
    probe, values, videos, pixelRatio: devicePixelRatio, safe: safe && !safe.matches('body,html') ? region(safe) : undefined,
    text: root instanceof HTMLElement ? root.innerText.slice(0, 256 * 1024) : probe.text,
    danmaku: collector?.danmakuDomSelectors?.flatMap(read) ?? []
  }
}
export type DocumentData = ReturnType<typeof readDocument>

export async function readPage(page: PageProtocol, domains: readonly string[], opts: PageReaderOptions) {
  const { frameTree } = await page.call<{ frameTree: { frame: { id: string; url: string; unreachableUrl?: string } } }>('Page.getFrameTree')
  const { frame } = frameTree
  if (frame.unreachableUrl || !allowedUrl(frame.url, domains)) throw new AgentError('INACTIVE_PAGE')
  const { executionContextId } = await page.call<{ executionContextId: number }>('Page.createIsolatedWorld', {
    frameId: frame.id, worldName: 'zhanying-observer'
  })
  const { result, exceptionDetails } = await page.call<{ result: { value: DocumentData }; exceptionDetails?: unknown }>('Runtime.evaluate', {
    expression: '(' + readDocument.toString() + ')(' + JSON.stringify(opts) + ')',
    contextId: executionContextId, returnByValue: true, timeout: 2_000, silent: true
  })
  if (exceptionDetails || !result.value || !allowedUrl(result.value.probe.url, domains)) throw new AgentError('PAGE_READ_DENIED')
  return result.value
}

/** Signal-only isolated-world observer. Keeps verification events responsive when MV3 is unavailable. */
function observeChanges(domains: string[]) {
  if (window.top !== window || location.protocol !== 'https:' || !domains.includes(location.hostname) || location.port) return
  const scope = globalThis as typeof globalThis & {
    __zhanyingChanged?: (marker: string) => void
    __zhanyingObserver?: MutationObserver
    __zhanyingSignals?: AbortController
  }
  scope.__zhanyingObserver?.disconnect()
  scope.__zhanyingSignals?.abort()
  const controller = scope.__zhanyingSignals = new AbortController()
  let frame: number | undefined
  let queued = false
  const send = () => {
    queued = false
    frame = undefined
    if (scope.__zhanyingObserver === observer) scope.__zhanyingChanged?.('changed')
  }
  const changed = () => {
    // Hidden documents may not paint again until a human activates the tab.
    if (document.hidden && frame !== undefined) {
      cancelAnimationFrame(frame)
      frame = undefined
      queued = false
    }
    if (queued) return
    queued = true
    if (document.hidden) queueMicrotask(send)
    else frame = requestAnimationFrame(send)
  }
  const observer = new MutationObserver(changed)
  document.addEventListener('visibilitychange', changed, { signal: controller.signal })
  scope.__zhanyingObserver = observer
  observer.observe(document, { childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'open', 'src'] })
}
export async function installChangeSignal(page: PageProtocol, domains: string[]) {
  const worldName = 'zhanying-observer'
  const name = '__zhanyingChanged'
  await page.call('Runtime.enable')
  await page.call('Runtime.addBinding', { name, executionContextName: worldName })
  const { identifier } = await page.call<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', {
    worldName, runImmediately: true, source: '(' + observeChanges.toString() + ')(' + JSON.stringify(domains) + ')'
  })
  return async () => {
    await page.call('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    await page.call('Runtime.removeBinding', { name })
  }
}
