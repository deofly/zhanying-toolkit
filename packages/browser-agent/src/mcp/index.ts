import { createInterface } from 'node:readline'
import { type Readable, type Writable } from 'node:stream'
import { type BrowserAgentPlugin, AgentError } from '../contracts'
import { agentVersion } from '../sdk'
import { periods } from '../core/recipe-engine'

const toolDescriptions = {
  browser_session_status: 'Read the current session’s browser and authentication status.',
  browser_collect_structured: 'Collect fields declared by a signed collector. No raw page content.',
  browser_capture_video_roi: 'Capture a signed collector’s bounded video region and frame difference.',
  browser_accessibility_snapshot: 'Read accessibility roles and depths without text or identifiers.',
  browser_network_capture_sample: 'Read redacted network field names without values, URLs or headers.'
}
const tools = Object.entries(toolDescriptions).map(([name, description]) => {
  const collect = name === 'browser_collect_structured' || name === 'browser_capture_video_roi'
  return {
    name, description, annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false, required: collect ? ['collectorKey'] : [],
      properties: collect ? {
        collectorKey: { type: 'string' }, period: { type: 'string', enum: periods },
        preserveCurrentPage: { type: 'boolean', description: 'Use a separate guarded tab for a signed destination.' }
      } : {}
    }
  }
})
type Message = { jsonrpc: '2.0'; method: string; id?: number | string; params?: Record<string, unknown> }
export interface McpScope {
  /** Bind a single authorized session. Never let a model choose or enumerate sessions. */
  sessionId: string
  /** Optional host constraint. A tool invocation cannot override true. */
  preserveCurrentPage?: boolean
  authorize: (sessionId: string, toolName: string) => boolean | Promise<boolean>
}
export function createMcpHandler(agent: BrowserAgentPlugin, scope: McpScope) {
  const sessionId = scope.sessionId
  const protect = scope.preserveCurrentPage === true
  const pending = new Map<number | string, AbortController>()
  async function request(message: Message) {
    const { id, method, params } = message
    const error = (code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result })
    if (message.jsonrpc !== '2.0' || typeof method !== 'string') return error(-32600, 'Invalid Request')
    if (method === 'notifications/cancelled') pending.get(params?.requestId as string | number)?.abort()
    if (id === undefined) return
    if (method === 'initialize') {
      const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
      const requested = String(params?.protocolVersion)
      return ok({
        protocolVersion: versions.includes(requested) ? requested : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: '@zhanying/browser-agent', version: agentVersion }
      })
    }
    if (method === 'ping') return ok({})
    if (method === 'tools/list') return ok({ tools })
    if (method !== 'tools/call') return error(-32601, 'Method not found')
    const tool = tools.find(t => t.name === params?.name)
    const args = (params?.arguments ?? {}) as Record<string, unknown>
    if (!tool || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => !Object.hasOwn(tool.inputSchema.properties, k)) ||
      tool.inputSchema.required.some(k => typeof args[k] !== 'string') ||
      (args.preserveCurrentPage !== undefined && typeof args.preserveCurrentPage !== 'boolean') ||
      (args.period !== undefined && !periods.some(period => period === args.period)) || pending.has(id)) {
      return error(-32602, 'Invalid parameters')
    }
    const op = new AbortController()
    pending.set(id, op)
    try {
      const check = async () => {
        if (!await scope.authorize(sessionId, tool.name)) throw new AgentError('FORBIDDEN')
        op.signal.throwIfAborted()
      }
      await check()
      let value: unknown
      let frame: string | undefined
      switch (tool.name) {
        case 'browser_session_status': value = { authState: await agent.getAuthState(sessionId) }; break
        case 'browser_accessibility_snapshot': value = await agent.accessibilitySnapshot(sessionId); break
        case 'browser_network_capture_sample': value = await agent.networkCaptureSample(sessionId); break
        default: {
          const { frameBase64, ...result } = await agent.collectOnce(sessionId, String(args.collectorKey), {
            period: args.period as typeof periods[number] | undefined,
            preserveCurrentPage: protect || args.preserveCurrentPage === true,
            wantFrame: tool.name === 'browser_capture_video_roi'
          }, op.signal)
          value = result
          if (tool.name === 'browser_capture_video_roi') frame = frameBase64
        }
      }
      await check()
      return ok({ content: [
        { type: 'text', text: JSON.stringify(value) },
        ...(frame ? [{ type: 'image', mimeType: 'image/jpeg', data: frame }] : [])
      ] })
    } catch (e) {
      return ok({ isError: true, content: [{ type: 'text', text: e instanceof AgentError ? e.code : 'OPERATION_FAILED' }] })
    } finally { pending.delete(id) }
  }
  return { request, close: () => { for (const op of pending.values()) op.abort() } }
}
export function serveMcp(agent: BrowserAgentPlugin, scope: McpScope, input: Readable = process.stdin, output: Writable = process.stdout) {
  const server = createMcpHandler(agent, scope)
  const lines = createInterface({ input, crlfDelay: Infinity })
  let closed = false
  const reply = (message: unknown) => { if (message && !closed) output.write(JSON.stringify(message) + '\n') }
  const invalid = () => reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
  lines.on('line', line => {
    try { void server.request(JSON.parse(line)).then(reply, invalid) }
    catch { invalid() }
  })
  lines.once('close', () => { closed = true; server.close() })
  return { close: () => lines.close() }
}
