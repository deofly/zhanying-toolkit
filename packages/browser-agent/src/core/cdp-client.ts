import { WebSocket } from 'ws'
import { AgentError } from '../contracts'

export type Params = Record<string, unknown>
type Listener = (method: string, params: Params) => void
export interface PageProtocol {
  call<T = Params>(method: string, params?: Params): Promise<T>
  listen(listener: Listener): () => void
}
export interface BackgroundPage extends PageProtocol {
  closeTab(): Promise<void>
  detached(): boolean
}
type Pending = { resolve: (data: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

/** Browser-level socket. CDP session ids are internal and never exposed to recipes or MCP. */
export class CdpClient {
  private readonly pending = new Map<number, Pending>()
  private readonly listeners = new Map<string, Set<Listener>>()
  private sequence = 0
  private constructor(private readonly socket: WebSocket) {
    socket.on('message', raw => {
      try {
        const { id, result, error, method, params, sessionId } = JSON.parse(raw.toString())
        const entry = this.pending.get(id)
        if (entry) {
          this.pending.delete(id)
          clearTimeout(entry.timer)
          if (error) entry.reject(new AgentError('CDP_REQUEST_FAILED'))
          else entry.resolve(result)
        } else if (method === 'Target.detachedFromTarget' && params?.sessionId) {
          const detached = this.listeners.get(params.sessionId)
          this.listeners.delete(params.sessionId)
          for (const fn of detached ?? []) fn('Inspector.detached', {})
        } else if (method && sessionId) {
          for (const fn of this.listeners.get(sessionId) ?? []) fn(method, params ?? {})
        }
      } catch { this.close() }
    })
    socket.on('error', () => this.close())
    socket.on('close', () => this.close())
  }
  static async connect(port: number, path: string) {
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || !/^\/devtools\/browser\/[a-f0-9-]+$/i.test(path)) {
      throw new AgentError('INVALID_CDP_ENDPOINT')
    }
    const socket = new WebSocket('ws://127.0.0.1:' + port + path, {
      handshakeTimeout: 5_000, perMessageDeflate: false, maxPayload: 16 * 1024 * 1024
    })
    return new Promise<CdpClient>((resolve, reject) => {
      socket.once('open', () => resolve(new CdpClient(socket)))
      socket.once('error', () => reject(new AgentError('CDP_CONNECTION_FAILED')))
    })
  }
  async call<T = Params>(method: string, params?: Params, sessionId?: string): Promise<T> {
    if (!this.alive) throw new AgentError('CDP_OFFLINE')
    const id = ++this.sequence
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new AgentError('CDP_TIMEOUT'))
      }, 10_000)
      this.pending.set(id, { resolve: result => resolve(result as T), reject, timer })
      this.socket.send(JSON.stringify({ method, params, sessionId, id }))
    })
  }
  get alive() { return this.socket.readyState === WebSocket.OPEN }
  async attachPage(): Promise<PageProtocol> {
    const { targetInfos } = await this.call<{ targetInfos: Array<{ type: string; url: string; targetId: string }> }>('Target.getTargets')
    const blank = targetInfos.find(target => target.type === 'page' && target.url === 'about:blank')
    const { targetId } = blank ?? await this.call<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })
    return this.attachTarget(targetId)
  }
  async openBackgroundPage(): Promise<BackgroundPage> {
    // Never attach to an arbitrary tab, even another about:blank. Enable Fetch before navigating.
    const { targetId } = await this.call<{targetId: string}>('Target.createTarget', {
      url: 'about:blank', background: true, newWindow: false
    })
    if (!targetId) throw new AgentError('BACKGROUND_TAB_UNAVAILABLE')
    try { return await this.attachTarget(targetId) }
    catch (error) {
      await this.call('Target.closeTarget', { targetId }).catch(() => {})
      throw error
    }
  }
  private async attachTarget(targetId: string): Promise<BackgroundPage> {
    const { sessionId } = await this.call<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
    if (!sessionId || this.listeners.has(sessionId)) throw new AgentError('INVALID_TARGET_SESSION')
    const listeners = new Set<Listener>()
    this.listeners.set(sessionId, listeners)
    return {
      call: <T>(method: string, params?: Params) => this.call<T>(method, params, sessionId),
      detached: () => !this.listeners.has(sessionId),
      closeTab: async () => {
        if (!this.listeners.has(sessionId)) return
        const closed = await this.call<{success: boolean}>('Target.closeTarget', { targetId })
        if (!closed.success) throw new AgentError('BACKGROUND_TAB_STILL_OPEN')
        this.listeners.delete(sessionId)
      },
      listen: listener => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    }
  }
  close() {
    this.listeners.clear()
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new AgentError('CDP_OFFLINE'))
    }
    this.pending.clear()
    if (this.alive) this.socket.terminate()
  }
}
