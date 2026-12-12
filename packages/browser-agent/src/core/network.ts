import { type SiteCollectorRecipe, type Fields } from '../contracts'
import { type PageProtocol, type Params } from './cdp-client'
import { projectNetwork, summarizeKeys } from './extraction'
import { allowedUrl, mayContinueRequest } from './read-only-enforcer'

type DataProjection = { fields: Fields; danmaku: string[] }
const maxBody = 2 * 1024 * 1024

/** Consume responses in the current main frame. Raw bodies, cookies, headers and URL queries are never retained. */
export class PassiveNetwork {
  private readonly requests = new Map<string, string>()
  private readonly responses = new Map<string, string>()
  private readonly sockets = new Map<string, string>()
  private readonly projected = new Map<string, DataProjection>()
  private readonly tasks = new Set<Promise<void>>()
  private samples: Array<{ method: 'GET' | 'WS'; keys: string[] }> = []
  private generation = 0
  private frameId?: string
  private loaderId?: string
  private armed = false
  private listening = false
  httpStatus?: number
  constructor(private readonly page: PageProtocol, private readonly recipe: SiteCollectorRecipe,
    private readonly failClosed: () => void) {}

  async init() {
    await this.page.call('Page.enable')
    await this.page.call('Network.enable', { maxResourceBufferSize: maxBody, maxTotalBufferSize: 4 * maxBody })
    await this.page.call('Network.setBypassServiceWorker', { bypass: true })
    const { frameTree } = await this.page.call<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree')
    this.frameId = frameTree.frame.id
  }
  async arm() {
    if (!this.armed) {
      await this.page.call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
      this.armed = true
    }
    this.listening = true
  }
  async manual() {
    this.clear()
    this.listening = false
    if (this.armed) {
      await this.page.call('Fetch.disable')
      this.armed = false
    }
  }
  clear() {
    this.generation++
    this.projected.clear()
    this.requests.clear()
    this.responses.clear()
    this.sockets.clear()
    this.samples.length = 0
  }
  async take(key: string) {
    await Promise.all(this.tasks)
    const result = this.projected.get(key) ?? { fields: {}, danmaku: [] }
    this.projected.delete(key)
    return result
  }
  sample() { return structuredClone(this.samples) }
  private project(path: string, method: 'GET' | 'WS', text: string) {
    if (!this.listening || text.length > maxBody) return
    let data: unknown
    try { data = JSON.parse(text) } catch { return }
    const keys = summarizeKeys(data)
    if (keys.length) {
      this.samples.push({ method, keys })
      if (this.samples.length > 64) this.samples.shift()
    }
    for (const [key, collector] of Object.entries(this.recipe.collectors)) {
      const current = this.projected.get(key) ?? { fields: {}, danmaku: [] }
      const { fields, danmaku } = projectNetwork(collector, path, method, data)
      Object.assign(current.fields, fields)
      current.danmaku = current.danmaku.concat(danmaku).slice(-1024)
      this.projected.set(key, current)
    }
  }
  handle(method: string, params: Params) {
    const id = String(params.requestId)
    const domains = this.recipe.allowedDomains
    if (method === 'Fetch.requestPaused') {
      const permitted = mayContinueRequest(params.request as {url: string; method: string}, domains)
      const action = permitted ? this.page.call('Fetch.continueRequest', { requestId: id })
        : this.page.call('Fetch.failRequest', { requestId: id, errorReason: 'BlockedByClient' })
      action.catch(this.failClosed)
      return
    }
    if (method === 'Network.requestWillBeSent') {
      const request = params.request as {url: string; method: string}
      if (params.frameId !== this.frameId) return
      if (params.type === 'Document') {
        this.loaderId = String(params.loaderId)
        this.httpStatus = undefined
        this.clear()
      }
      this.requests.delete(id)
      if (this.listening && (params.type === 'XHR' || params.type === 'Fetch') && mayContinueRequest(request, domains)) {
        this.requests.set(id, new URL(request.url).pathname)
      }
    } else if (method === 'Network.responseReceived') {
      if (params.frameId !== this.frameId || (this.loaderId && this.loaderId !== params.loaderId)) return
      const { status, url } = params.response as { status: number; url: string }
      if (params.type === 'Document') this.httpStatus = status
      if (this.requests.has(id) && status >= 200 && status < 300 && allowedUrl(url, domains)) {
        this.responses.set(id, new URL(url).pathname)
      }
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      const path = this.responses.get(id)
      this.requests.delete(id)
      this.responses.delete(id)
      if (!path || !this.listening || method !== 'Network.loadingFinished' || Number(params.encodedDataLength) > maxBody) return
      const generation = this.generation
      const task = this.page.call<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId: id })
        .then(({ body, base64Encoded }) => {
          if (generation === this.generation) this.project(path, 'GET', base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body)
        }).catch(() => {}).finally(() => this.tasks.delete(task))
      this.tasks.add(task)
    } else if (method === 'Network.webSocketCreated' && this.listening && allowedUrl(String(params.url), domains, true)) {
      this.sockets.set(id, new URL(String(params.url)).pathname)
    } else if (method === 'Network.webSocketFrameReceived' && this.listening) {
      const path = this.sockets.get(id)
      const frame = params.response as { opcode: number; payloadData: string }
      if (path && frame.opcode === 1) this.project(path, 'WS', frame.payloadData)
    } else if (method === 'Network.webSocketClosed') this.sockets.delete(id)
  }
}
