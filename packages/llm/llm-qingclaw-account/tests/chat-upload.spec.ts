/** Verify the account adapter's upload negotiation and pre-order fallback boundaries. */
import { Buffer } from 'node:buffer'
import { gunzipSync } from 'node:zlib'
import { afterEach, expect, it, vi } from 'vitest'
import { ChatOrder } from '../src/billing-context.ts'
import { ChatUploadTransport } from '../src/chat-upload.ts'
import { AccountRequestTiming } from '../src/request-timing.ts'

const endpoint = 'https://api.qingclaw.com/v1/chat/completions'
const binding = { sessionKey: 'login', key: 'qcg_fixture', directTools: true }
const rejected = { error: { code: 'gateway_rejected', message: 'Request rejected by gateway' } }
const advertised = { 'x-qc-chat-upload': 'gzip-v1' }
const old = { status: 415, headers: { 'cache-control': 'no-store' } }
const payload = '测'.repeat(349_525) + '!'

function operation(body = payload, input = endpoint) {
  const order = new ChatOrder(binding.sessionKey)
  const headers = new Headers({
    authorization: 'Bearer ' + binding.key, 'content-type': 'application/json', 'idempotency-key': order.id(binding.sessionKey),
    'x-qc-step': '1', 'content-length': String(Buffer.byteLength(body)),
  })
  const abort = new AbortController()
  return {
    order, input, binding, abort, keys: { isCurrent: vi.fn(async () => true) }, timing: new AccountRequestTiming(),
    init: { headers, body, signal: abort.signal, method: 'POST', redirect: 'error' as const },
  }
}

function offer() {
  return new Response(null, { status: 204, headers: advertised })
}

afterEach(() => {
  vi.restoreAllMocks()
})

it('checks the exact UTF-8 boundary and strips stale length without forwarding session headers to the probe', async () => {
  const op = operation()
  let probes = 0
  let posts = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init)
    if (req.method === 'GET') {
      probes++
      expect(req.url).toBe('https://api.qingclaw.com/v1/chat/upload')
      expect([...req.headers.keys()]).toEqual(['authorization'])
      expect(req.cache).toBe('no-store')
      expect(req.redirect).toBe('error')
      return offer()
    }
    posts++
    expect(req.headers.has('content-length')).toBe(false)
    expect(req.headers.get('content-encoding')).toBe('gzip')
    expect(req.headers.get('x-qc-step')).toBe('1')
    expect(gunzipSync(Buffer.from(await req.arrayBuffer())).equals(Buffer.from(payload))).toBe(true)
    return new Response()
  })
  expect(Buffer.byteLength(payload)).toBe(1 << 20)
  await new ChatUploadTransport().send(op)
  expect([probes, posts]).toEqual([1, 1])
  expect(op.init.headers.has('content-encoding')).toBe(false)
})

it.each(['small', 'oversize', 'legacy', 'alternate', 'encoded', 'missing key'])('skips probes for %s requests', async (variant) => {
  const op = operation()
  if (variant === 'small') op.init.body = payload.slice(0, -1)
  if (variant === 'oversize') op.init.body = 'a'.repeat((32 << 20) + 1)
  if (variant === 'legacy') op.init.headers.set('authorization', 'Bearer legacy')
  if (variant === 'alternate') op.input = 'https://example.test/v1/chat/completions'
  if (variant === 'encoded') op.init.headers.set('content-encoding', 'gzip')
  if (variant === 'missing key') op.init.headers.delete('idempotency-key')
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    expect(init === op.init).toBe(true)
    return new Response()
  })
  await new ChatUploadTransport().send(op)
  expect(transport).toHaveBeenCalledTimes(1)
})

it.each(['failed', 'unrecognized', 'different version'])('uses original JSON after a %s probe', async (scenario) => {
  const op = operation()
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    if (init?.method === 'GET') {
      if (scenario === 'failed') throw new TypeError('connection lost')
      if (scenario === 'unrecognized') return new Response(null, { status: 200, headers: advertised })
      return new Response(null, { status: 204, headers: { 'x-qc-chat-upload': 'gzip-v2' } })
    }
    expect(init === op.init).toBe(true)
    return new Response()
  })
  await new ChatUploadTransport().send(op)
  expect(send).toHaveBeenCalledTimes(2)
})

it.each(['probe', 'fallback', 'cancel'])('checks login and cancellation after %s', async (scenario) => {
  const op = operation()
  let posts = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    if (init?.method === 'GET') {
      if (scenario === 'cancel') op.abort.abort()
      if (scenario === 'probe') op.keys.isCurrent.mockResolvedValue(false)
      return offer()
    }
    posts++
    op.keys.isCurrent.mockResolvedValue(false)
    return Response.json(rejected, old)
  })
  await expect(new ChatUploadTransport().send(op)).rejects.toBeDefined()
  expect(posts).toBe(scenario === 'fallback' ? 1 : 0)
})

it.each([
  [415, rejected, {}], [415, { ...rejected, state: 'pending' }, old.headers], [415, { ...rejected, note: 'proxy' }, old.headers],
  [415, { error: { code: 'provider_rejected' } }, old.headers], [400, rejected, old.headers],
  [408, rejected, old.headers], [413, rejected, old.headers], [429, rejected, old.headers], [502, rejected, old.headers],
] as const)('never downgrades an ambiguous HTTP %i', async (status, body, headers) => {
  const op = operation()
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    if (init?.method === 'GET') return offer()
    return Response.json(body, { status, headers })
  })
  const res = await new ChatUploadTransport().send(op)
  expect(res.status).toBe(status)
  expect(await res.json()).toEqual(body)
  expect(send).toHaveBeenCalledTimes(2)
  expect(op.order.retryingUpload).toBe(false)
})

it('shares the existing upload retry budget with a rejected compressed request', async () => {
  const op = operation()
  expect(op.order.claimUploadRetry()).toBe(true)
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    if (init?.method === 'GET') return offer()
    return Response.json(rejected, old)
  })
  expect((await new ChatUploadTransport().send(op)).status).toBe(415)
  expect(send).toHaveBeenCalledTimes(2)
})

it('bounds compressed uploads and recovers capacity after cancellation', async () => {
  const queued = Promise.withResolvers<undefined>()
  const transport = new ChatUploadTransport()
  let probes = 0
  const encodings: (string | null)[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    if (init?.method === 'GET') {
      probes++
      await queued.promise
      return offer()
    }
    encodings.push(new Headers(init?.headers).get('content-encoding'))
    return new Response()
  })
  const op = operation()
  const first = transport.send(op)
  const second = transport.send(operation())
  await transport.send(operation())
  expect(probes).toBe(2)
  op.abort.abort()
  queued.resolve(undefined)
  await expect(first).rejects.toBeDefined()
  await second
  await transport.send(operation())
  expect(encodings).toEqual([null, 'gzip', 'gzip'])
})
