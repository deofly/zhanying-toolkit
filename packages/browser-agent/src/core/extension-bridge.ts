import { cp, readFile, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { IncomingMessage } from 'node:http'
import { once } from 'node:events'
import { WebSocketServer } from 'ws'

/** A signal-only loopback channel. Neither URLs nor page data travel through this socket. */
export async function startExtensionBridge(folder: string, domains: readonly string[], notify: () => void) {
  const protocol = randomBytes(32).toString('hex')
  const server = new WebSocketServer({
    host: '127.0.0.1', port: 0, path: '/', maxPayload: 64, perMessageDeflate: false,
    verifyClient: ({ origin, req }: { origin: string; req: IncomingMessage }) => /^chrome-extension:\/\/[a-p]{32}$/.test(origin)
      && req.headers['sec-websocket-protocol'] === protocol
  })
  server.on('connection', ws => {
    notify()
    ws.on('close', notify)
    ws.on('error', () => ws.terminate())
    ws.on('message', data => { if (data.toString() === 'changed') notify() })
  })
  const close = async () => {
    for (const ws of server.clients) ws.terminate()
    server.close()
    await rm(folder, { recursive: true, force: true })
  }
  try {
    await once(server, 'listening')
    const { port } = server.address() as { port: number }
    const source = join(__dirname, '../extension')
    await cp(source, folder, { recursive: true })
    const hosts = domains.map(host => 'https://' + host + '/*')
    const manifest = JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8'))
    manifest.host_permissions = hosts
    manifest.content_scripts = [{ matches: hosts, js: ['content-observer.js'], run_at: 'document_idle' }]
    const bridge = { endpoint: 'ws://127.0.0.1:' + port + '/', protocol, hosts }
    await writeFile(join(folder, 'bridge.js'), 'const bridge=' + JSON.stringify(bridge), { mode: 0o600 })
    await writeFile(join(folder, 'manifest.json'), JSON.stringify(manifest))
    return { close, connected: () => server.clients.size > 0 }
  } catch (error) { await close(); throw error }
}
