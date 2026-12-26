import { Buffer } from 'node:buffer'
import { afterEach, expect, it, vi } from 'vitest'
import type { AccountRequestCredential, DeepSeekAccount, PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { ModelTokenCache } from '../src/model-token.ts'

const caches: ModelTokenCache[] = []
afterEach(async () => {
  await Promise.all(caches.splice(0).map(cache => cache.dispose()))
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function jwt(exp: number, suffix = 'signature'): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ exp })}.${suffix}`
}

function success(token: string, exp: number): Response {
  return Response.json({
    code: 0,
    data: { biz_code: 0, biz_data: { token, token_type: 'Bearer', expires_in: 900, expires_at: exp } },
  })
}

function fixture(options: {
  now?: () => number
  request: typeof fetch
  session?: () => PlatformSession | null
}) {
  const rejectToken = vi.fn(async (): Promise<void> => {})
  const account: Pick<DeepSeekAccount, 'getPlatformSession'> & {
    resolveRequestCredential: (url: string) => Promise<AccountRequestCredential>
  } = {
    getPlatformSession: async () => options.session?.() ?? {
      origin: 'https://beta.qingclaw.com', token: 'device-session', userId: null,
      requestHeaders: { cookie: 'deployment=beta' },
    },
    resolveRequestCredential: async () => ({
      headers: { 'x-dsh-auth-token': 'device-session' }, revoked: new AbortController().signal, reject: rejectToken,
    }),
  }
  const cache = new ModelTokenCache({
    account,
    timeoutMs: () => 30_000,
    ...options.now === undefined ? {} : { now: options.now },
    request: options.request,
  })
  caches.push(cache)
  return { cache, rejectToken }
}

it('refuses a website token for a login other than the one the gateway selected', async () => {
  const request = vi.fn(async () => new Response(null, { status: 401 }))
  const { cache } = fixture({
    session: () => ({ origin: 'https://site.test', token: 'second', userId: null, requestHeaders: {} }),
    request,
  })
  await expect(cache.resolveWithOrigin('https://site.test\nfirst')).rejects.toMatchObject({ code: 'ABORTED' })
  expect(request).not.toHaveBeenCalled()
})

it('single-flights exchange requests and sends only the device token to Platform', async () => {
  const now = 1_800_000_000_000
  const token = jwt(now / 1_000 + 900)
  const response = Promise.withResolvers<Response>()
  const requests: Request[] = []
  const request: typeof fetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    requests.push(new Request(input, init))
    return await response.promise
  })
  const { cache, rejectToken } = fixture({ now: () => now, request })
  const first = cache.resolve()
  const second = cache.resolve()
  await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(1) })
  response.resolve(success(token, now / 1_000 + 900))
  await expect(Promise.all([first, second])).resolves.toEqual([token, token])
  expect(requests[0]?.url).toBe('https://beta.qingclaw.com/auth-api/v0/dsh/model_token')
  expect(requests[0]?.method).toBe('POST')
  expect(requests[0]?.headers.get('x-dsh-auth-token')).toBe('device-session')
  expect(requests[0]?.headers.get('cookie')).toBe('deployment=beta')
  expect(await requests[0]?.text()).toBe('{}')
  expect(rejectToken).not.toHaveBeenCalled()
})

it('caches until exp minus 60 seconds and then exchanges again', async () => {
  let now = 1_800_000_000_000
  const firstExp = now / 1_000 + 900
  const secondExp = firstExp + 900
  const tokens = [jwt(firstExp, 'first'), jwt(secondExp, 'second')]
  let requests = 0
  const request: typeof fetch = vi.fn(async () => {
    requests += 1
    return success(tokens.shift()!, requests === 1 ? firstExp : secondExp)
  })
  const { cache } = fixture({ now: () => now, request })
  const first = await cache.resolve()
  expect(await cache.resolve()).toBe(first)
  expect(request).toHaveBeenCalledTimes(1)
  now = firstExp * 1_000 - 60_000
  expect(await cache.resolve()).not.toBe(first)
  expect(request).toHaveBeenCalledTimes(2)
})

it('clears only a gateway-rejected short JWT', async () => {
  const now = 1_800_000_000_000
  const exp = now / 1_000 + 900
  let issuance = 0
  const request: typeof fetch = vi.fn(async () => {
    issuance += 1
    return success(jwt(exp + issuance, `token-${issuance}`), exp + issuance)
  })
  const { cache, rejectToken } = fixture({ now: () => now, request })
  const first = await cache.resolve()
  cache.reject('another-token')
  expect(await cache.resolve()).toBe(first)
  cache.reject(first!)
  expect(await cache.resolve()).not.toBe(first)
  expect(request).toHaveBeenCalledTimes(2)
  expect(rejectToken).not.toHaveBeenCalled()
})

it('does not publish an in-flight short JWT after signed-out state clears the cache', async () => {
  const now = 1_800_000_000_000
  const exp = now / 1_000 + 900
  const firstResponse = Promise.withResolvers<Response>()
  let requests = 0
  const request: typeof fetch = vi.fn(async () => {
    requests += 1
    if (requests === 1) return await firstResponse.promise
    return success(jwt(exp, 'replacement'), exp)
  })
  const { cache, rejectToken } = fixture({ now: () => now, request })
  const pending = cache.resolve()
  await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(1) })
  cache.clear()
  firstResponse.resolve(success(jwt(exp, 'invalidated'), exp))
  await expect(pending).rejects.toMatchObject({ code: 'ABORTED' })
  await expect(cache.resolve()).resolves.toBe(jwt(exp, 'replacement'))
  expect(request).toHaveBeenCalledTimes(2)
  expect(rejectToken).not.toHaveBeenCalled()
})

it('clears the matching long-lived device session only when model_token answers 401', async () => {
  const unauthorized: typeof fetch = vi.fn(async () => new Response(null, { status: 401 }))
  const first = fixture({ request: unauthorized })
  await expect(first.cache.resolve()).rejects.toMatchObject({ code: 'ACCOUNT_SIGN_IN_REQUIRED' })
  expect(first.rejectToken).toHaveBeenCalledOnce()

  const forbidden: typeof fetch = vi.fn(async () => new Response(null, { status: 403 }))
  const second = fixture({ request: forbidden })
  await expect(second.cache.resolve()).rejects.toMatchObject({ code: 'HTTP_403' })
  expect(second.rejectToken).not.toHaveBeenCalled()
})

it('rejects a response whose declared expiry disagrees with its JWT', async () => {
  const now = 1_800_000_000_000
  const exp = now / 1_000 + 900
  const request: typeof fetch = vi.fn(async () => success(jwt(exp), exp + 1))
  const { cache } = fixture({ now: () => now, request })
  await expect(cache.resolve()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
})

it('retries a failed socket before reporting the token service as unreachable', async () => {
  const now = 1_800_000_000_000
  const exp = now / 1_000 + 900
  let attempts = 0
  const request: typeof fetch = vi.fn(async () => {
    attempts += 1
    if (attempts < 3) throw new TypeError('fetch failed')
    return success(jwt(exp), exp)
  })
  const { cache } = fixture({ now: () => now, request })

  vi.useFakeTimers()
  const refresh = Promise.all([cache.resolve(), cache.resolve()])
  await vi.advanceTimersByTimeAsync(999)
  expect(request).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(6_001)
  await expect(refresh).resolves.toEqual([jwt(exp), jwt(exp)])
  expect(request).toHaveBeenCalledTimes(3)
})

it('reports TRANSPORT only after three consecutive transport failures', async () => {
  const request: typeof fetch = vi.fn(async () => { throw new TypeError('fetch failed') })
  const { cache } = fixture({ request })

  vi.useFakeTimers()
  const result = expect(cache.resolve()).rejects.toMatchObject({
    code: 'TRANSPORT', message: 'Could not reach the QingClaw model-token service.',
  })
  await vi.advanceTimersByTimeAsync(7_000)
  await result
  expect(request).toHaveBeenCalledTimes(3)
})

it('recovers a 14-minute refresh after a stalled connection and temporary unavailability', async () => {
  vi.useFakeTimers()
  const now = 1_800_000_000_000
  vi.setSystemTime(now)
  const exp = now / 1_000 + 900
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(success(jwt(exp), exp))
    .mockImplementationOnce(() => new Promise<Response>(() => {}))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(success(jwt(exp + 900), exp + 900))
  const { cache } = fixture({ request })
  await expect(cache.resolve()).resolves.toBe(jwt(exp))
  await vi.advanceTimersByTimeAsync(840_000)
  const refresh = cache.resolve()
  await vi.advanceTimersByTimeAsync(14_500)
  await expect(refresh).resolves.toBe(jwt(exp + 900))
  expect(request).toHaveBeenCalledTimes(4)
  expect(request.mock.calls[1]![1]?.signal?.aborted).toBe(true)
})

it('ends recovery on sign-out without sending the old device credential again', async () => {
  vi.useFakeTimers()
  const request = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('offline'))
  const { cache } = fixture({ request })
  const finished = expect(cache.resolve()).rejects.toMatchObject({ code: 'ABORTED' })
  await vi.advanceTimersByTimeAsync(500)
  cache.clear()
  await vi.advanceTimersByTimeAsync(10_000)
  await finished
  expect(request).toHaveBeenCalledOnce()
})

it.each(['matched', 'replaced', 'stalled'] as const)('checks the exact credential before applying a 401 (%s)', async (mode) => {
  vi.useFakeTimers()
  const session = { origin: 'https://account.test', token: 'device', userId: null, requestHeaders: {} }
  const login = Promise.withResolvers<typeof session>()
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }))
  const reject = vi.fn(async (): Promise<void> => { cache.clear() })
  const cache = new ModelTokenCache({
    account: {
      getPlatformSession: vi.fn(async () => session).mockResolvedValueOnce(session)
        .mockImplementationOnce(async () => mode === 'stalled' ? await login.promise : session),
      resolveRequestCredential: async () => ({
        headers: { 'x-dsh-auth-token': mode === 'replaced' ? 'other' : session.token },
        revoked: new AbortController().signal, reject,
      }),
    },
    request, timeoutMs: () => 30_000,
  })
  caches.push(cache)
  const result = vi.fn()
  const outcome = cache.resolve().then(result, result)
  try {
    await vi.advanceTimersByTimeAsync(30_000)
    const code = mode === 'matched' ? 'ACCOUNT_SIGN_IN_REQUIRED' : 'ABORTED'
    expect(result).toHaveBeenCalledWith(expect.objectContaining({ code }))
    await outcome
    expect(request).toHaveBeenCalledOnce()
    expect(reject).toHaveBeenCalledTimes(mode === 'matched' ? 1 : 0)
  } finally { login.resolve(session) }
})
