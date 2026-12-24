import { once } from 'node:events'
import { createServer } from 'node:http'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { RemoteWebPlugin } from '../src/mobile/remote-web.ts'

const cookie = 'dsh-desktop-session=' + 'A'.repeat(43)
const html = '<html>测试文档</html>'.repeat(60_000)
const rpc = (method: string) => JSON.stringify({
  type: 'client-request', rpcId: 'r1', method, payload: { args: {} },
})

async function fixture() {
  const seen: { url: string; method?: string | undefined; cookie?: string | undefined; type?: string | undefined; body: Buffer }[] = []
  const waiting = Promise.withResolvers<boolean>()
  const cancelled = Promise.withResolvers<boolean>()
  const server = createServer((req, res) => {
    const body: Buffer[] = []
    req.on('data', (chunk: Buffer) => { body.push(chunk) })
    req.on('end', () => {
      const url = req.url ?? ''
      seen.push({ url, cookie: req.headers.cookie, type: req.headers['content-type'], method: req.method, body: Buffer.concat(body) })
      if (url === '/assets/redirect') {
        res.writeHead(302, { location: '/private' }).end()
        return
      }
      if (url === '/assets/wait') {
        res.on('close', () => { cancelled.resolve(true) })
        waiting.resolve(true)
        return
      }
      res.setHeader('set-cookie', cookie)
      res.setHeader('content-type', url === '/' ? 'text/html; charset=utf-8' : 'application/json')
      if (url === '/assets/secret') res.end(cookie)
      else if (url === '/') res.end(html)
      else res.end('{"ok":true}')
    })
  })
  const mux = new WebSocketServer({ server, path: '/api/remote.mux' })
  const connection = Promise.withResolvers<{ cookie: string | undefined; path: string | undefined }>()
  mux.on('connection', (socket, req) => {
    connection.resolve({ cookie: req.headers.cookie, path: req.url })
    socket.on('message', (data) => { if (Buffer.isBuffer(data)) socket.send(data.toString()) })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing Host port')
  const origin = 'http://127.0.0.1:' + String(address.port)
  const events: Record<string, unknown>[] = []
  const options = { harnessUrl: () => origin, harnessCookie: () => cookie }
  const plugin = new RemoteWebPlugin(options, (value) => { events.push(value) })
  onTestFinished(async () => {
    plugin.stop()
    for (const client of mux.clients) client.terminate()
    mux.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  })
  return { seen, options, events, plugin, mux, connection: connection.promise, waiting: waiting.promise, cancelled: cancelled.promise }
}

describe('approved remote Web transport', () => {
  it('reads the authenticated index and exact combo URLs, forwarding bytes without the credential or response headers', async () => {
    const { plugin, seen } = await fixture()
    const response = await plugin.request({ op: 'get', path: '/' })
    expect(response).toMatchObject({ status: 200, contentType: 'text/html; charset=utf-8', encoding: 'gzip' })
    expect(Object.keys(response).sort()).toEqual(['contentType', 'data', 'encoding', 'status'])
    expect(gunzipSync(Buffer.from(String(response.data), 'base64')).toString()).toBe(html)
    const combo = '/plugins/??@scope/a/client.js,@scope/b/client.js&rev=abcdef123456'
    const bundle = await plugin.request({ op: 'get', path: combo })
    expect(bundle).toEqual({ status: 200, contentType: 'application/json', encoding: 'identity', data: Buffer.from('{"ok":true}').toString('base64') })
    await plugin.request({ op: 'get', path: '/assets/app.js' })
    expect(seen.map(request => request.url)).toEqual(['/', combo, '/assets/app.js'])
    expect(seen.every(request => request.cookie === cookie && request.method === 'GET')).toBe(true)
  })

  it('only posts matching RPC envelopes and blocks invitations, token links and raw file requests', async () => {
    const { plugin, seen } = await fixture()
    for (const method of ['session/list', '$events/result']) {
      await plugin.request({ op: 'post', path: '/api/' + method, body: rpc(method) })
      expect(seen.at(-1)).toEqual({
        url: '/api/' + method, method: 'POST', type: 'application/json', cookie, body: Buffer.from(rpc(method)),
      })
    }
    for (const method of ['session/uploadFileBinary', 'remoteConnection/loginUrl', 'remoteConnection/decidePairing', 'remoteConnection/create']) {
      await expect(plugin.request({ op: 'post', path: '/api/' + method, body: rpc(method) })).rejects.toThrow()
    }
    for (const body of [rpc('session/history'), 'null', '{"method":"session/list"}', 'garbage', 'x'.repeat(1024 * 1024 + 1)]) {
      await expect(plugin.request({ op: 'post', path: '/api/session/list', body })).rejects.toThrow()
    }
    expect(seen).toHaveLength(2)
  })

  it('rejects foreign Hosts and disallows caller-selected authority, credentials, traversal, redirects and secret echoes', async () => {
    const { plugin, seen } = await fixture()
    for (const origin of ['https://example.test:80', 'http://127.0.0.1:80@elsewhere', 'http://127.0.0.1:6000/private']) {
      expect(() => new RemoteWebPlugin({ harnessUrl: () => origin, harnessCookie: () => cookie }, () => {})).toThrow()
    }
    for (const path of ['http://example.org', '//example.org', '/api/file?path=/x', '/?token=a', '/plugins/../private',
      '/assets/%2E%2E/private', '/plugins/%252f..', '/assets/..\\private', '/assets/x#t', '/plugins/x\n', '/assets//x']) {
      await expect(plugin.request({ op: 'get', path })).rejects.toThrow()
    }
    await expect(plugin.request({ op: 'get', path: '/', headers: { cookie: 'other' } })).rejects.toThrow()
    await expect(plugin.request({ op: 'socket.open', path: '/anything' })).rejects.toThrow()
    expect(seen).toHaveLength(0)
    await expect(plugin.request({ op: 'get', path: '/assets/redirect' })).rejects.toThrow('Desktop Web request failed.')
    await expect(plugin.request({ op: 'get', path: '/assets/secret' })).rejects.toThrow('Invalid remote Web request.')
    expect(seen.map(request => request.url)).toEqual(['/assets/redirect', '/assets/secret'])
  })

  it('sends ordered file bytes exactly once to the Host after completion, without accepting malformed parts', async () => {
    const { plugin, seen } = await fixture()
    const path = '/api/session/uploadFileBinary?sessionId=s-1&mediaType=image%2Fpng&name=%E6%B5%8B%E8%AF%95.png'
    const { uploadId } = await plugin.request({ op: 'upload.open', path })
    const part = Buffer.alloc(48 * 1024, 5)
    const payload = { op: 'upload.chunk', uploadId, offset: 0, data: part.toString('base64') }
    await expect(plugin.request({ ...payload, data: 'bad!' })).rejects.toThrow()
    await expect(plugin.request({ ...payload, data: Buffer.alloc(part.length + 1).toString('base64') })).rejects.toThrow()
    await plugin.request(payload)
    await expect(plugin.request(payload)).rejects.toThrow()
    await plugin.request({ ...payload, offset: part.length, data: 'AQI=' })
    expect(seen).toHaveLength(0)
    const response = await plugin.request({ op: 'upload.complete', uploadId })
    expect(response.status).toBe(200)
    expect(seen).toEqual([{ url: path, method: 'POST', type: 'application/octet-stream', cookie, body: Buffer.concat([part, Buffer.from([1, 2])]) }])
    await expect(plugin.request({ op: 'upload.complete', uploadId })).rejects.toThrow()
  })

  it('limits outstanding uploads, checks their scope, and drops aborted and idle transfers', async () => {
    const { plugin, seen } = await fixture()
    const path = '/api/session/uploadFileBinary?sessionId=s'
    for (const invalid of ['/api/session/list?sessionId=s', path + '&sessionId=y', path + '&url=x', path + '&name=..%2Fx']) {
      await expect(plugin.request({ op: 'upload.open', path: invalid })).rejects.toThrow()
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const open = { op: 'upload.open', path }
      const a = await plugin.request(open)
      const b = await plugin.request(open)
      await expect(plugin.request(open)).rejects.toThrow()
      await plugin.request({ op: 'upload.abort', uploadId: a.uploadId })
      await expect(plugin.request({ op: 'upload.complete', uploadId: a.uploadId })).rejects.toThrow()
      vi.advanceTimersByTime(91_000)
      await expect(plugin.request({ op: 'upload.complete', uploadId: b.uploadId })).rejects.toThrow()
      expect(seen).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses only one authenticated gateway stream, forwards text in order and reports remote closure', async () => {
    const { plugin, events, mux, connection } = await fixture()
    await plugin.request({ op: 'socket.open' })
    expect(await connection).toEqual({ cookie, path: '/api/remote.mux' })
    await expect(plugin.request({ op: 'socket.open' })).rejects.toThrow()
    await expect(plugin.request({ op: 'socket.send', data: '{}' })).rejects.toThrow()
    const data = JSON.stringify({ type: 'open', streamId: 'hello', endpoint: '$events', payload: { args: {} } })
    await plugin.request({ op: 'socket.send', data })
    await vi.waitFor(() => { expect(events).toEqual([{ event: 'socket.message', data }]) })
    for (const client of mux.clients) client.close()
    await vi.waitFor(() => { expect(events.at(-1)).toEqual({ event: 'socket.close' }) })
    await expect(plugin.request({ op: 'socket.send', data })).rejects.toThrow()
  })

  it('aborts pending HTTP work and the socket on stop without publishing late events', async () => {
    const { plugin, events, mux, waiting, cancelled } = await fixture()
    await plugin.request({ op: 'socket.open' })
    const failed = expect(plugin.request({ op: 'get', path: '/assets/wait' })).rejects.toThrow()
    await waiting
    plugin.stop()
    plugin.stop()
    await Promise.all([failed, cancelled])
    await vi.waitFor(() => { expect(mux.clients.size).toBe(0) })
    expect(events).toEqual([])
    await expect(plugin.request({ op: 'get', path: '/' })).rejects.toThrow()
  })

  it('never carries an existing approval to a replaced local Host', async () => {
    const { plugin, options, seen } = await fixture()
    options.harnessCookie = () => 'dsh-desktop-session=' + 'B'.repeat(43)
    await expect(plugin.request({ op: 'get', path: '/' })).rejects.toThrow('expired')
    options.harnessCookie = () => cookie
    await expect(plugin.request({ op: 'get', path: '/' })).rejects.toThrow('expired')
    expect(seen).toEqual([])
  })
})
