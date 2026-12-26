/** Both credential endpoints use the current device login and the same transport rules. */
import { describe, expect, it, vi } from 'vitest'
import { ModelKeyCache } from '../src/model-key.ts'
import { ModelTokenCache } from '../src/model-token.ts'

describe.each(['model-key', 'model-token'])('%s transport', (kind) => {
  function fixture(response: Response, timeoutMs = 1_000) {
    const session = {
      origin: 'https://account.test', token: 'device', userId: null,
      requestHeaders: { 'x-device': 'test', 'x-dsh-auth-token': 'stale', accept: 'text/plain', 'content-type': 'text/plain' },
    }
    const request = vi.fn<typeof fetch>().mockResolvedValue(response)
    const account = { getPlatformSession: vi.fn(async () => session), refreshUsage: async () => {} }
    const dependencies = { account, request, timeoutMs: () => timeoutMs }
    const cache = kind === 'model-key' ? new ModelKeyCache(dependencies) : new ModelTokenCache(dependencies)
    return { cache, request, switchAccount: () => account.getPlatformSession.mockResolvedValue({ ...session, token: 'other' }) }
  }

  it('overrides stale headers and reports interrupted response bodies as transport failures', async () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('interrupted')) } })
    const { cache, request } = fixture(new Response(body))
    try {
      await expect(cache.resolve()).rejects.toMatchObject({ code: 'TRANSPORT', message: `QingClaw ${kind} response was interrupted.` })
      expect(request).toHaveBeenCalledOnce()
      const [url, init] = request.mock.calls[0]!
      expect(url).toBe('https://account.test/auth-api/v0/dsh/' + kind.replace('-', '_'))
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', body: '{}' })
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      const headers = new Headers(init?.headers)
      expect(headers.get('x-device')).toBe('test')
      expect(headers.get('x-dsh-auth-token')).toBe('device')
      expect(headers.get('accept')).toBe('application/json')
      expect(headers.get('content-type')).toBe('application/json')
    } finally { await cache.dispose() }
  })

  it('preserves invalid response errors', async () => {
    const { cache, request } = fixture(new Response('invalid'))
    try {
      await expect(cache.resolve()).rejects.toMatchObject({ code: 'INVALID_RESPONSE', message: `QingClaw ${kind} response is not JSON` })
      expect(request).toHaveBeenCalledOnce()
    } finally { await cache.dispose() }
  })

  it('does not retry the original exchange after a login change', async () => {
    vi.useFakeTimers()
    const { cache, request, switchAccount } = fixture(new Response(null, { status: 503 }), 30_000)
    try {
      const outcome = expect(cache.resolve()).rejects.toMatchObject({ code: 'ABORTED' })
      await vi.advanceTimersByTimeAsync(500)
      switchAccount()
      await vi.advanceTimersByTimeAsync(500)
      await outcome
      expect(request).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      await cache.dispose()
    }
  })

  it('aborts a pending body read on sign-out without retrying the device credential', async () => {
    const reading = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    const body = new ReadableStream<Uint8Array>({ pull(controller) { reading.resolve(controller) } }, { highWaterMark: 0 })
    const { cache, request } = fixture(new Response(body))
    try {
      const outcome = expect(cache.resolve()).rejects.toMatchObject({ code: 'ABORTED' })
      const controller = await reading.promise
      cache.clear()
      controller.error(new Error('interrupted'))
      await outcome
      expect(request).toHaveBeenCalledOnce()
      expect(request.mock.calls[0]![1]?.signal?.aborted).toBe(true)
    } finally { await cache.dispose() }
  })
})
