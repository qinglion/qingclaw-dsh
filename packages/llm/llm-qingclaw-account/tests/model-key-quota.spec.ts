/** Account-bound, coalesced balance reconciliation after a gateway quota refusal. */
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { expect, it, vi } from 'vitest'
import { gatewayMedia } from '../src/gateway-media.ts'
import { ModelKeyCache } from '../src/model-key.ts'

const first = { token: 'device-one', origin: 'https://beta.qingclaw.test', userId: null }
const second = { ...first, token: 'device-two' }

function key(): Response {
  return Response.json({ code: 0, data: { biz_code: 0, biz_data: { api_key: 'same-persistent-key' } } })
}

function fixture(response: (count: number) => Response | Promise<Response>) {
  let session: PlatformSession | null = first
  const tokens: string[] = []
  const refreshUsage = vi.fn(async (_token: string) => {})
  const cache = new ModelKeyCache({
    account: { getPlatformSession: async () => session, refreshUsage },
    timeoutMs: () => 3_000,
    request: async (_input, init) => {
      tokens.push(new Headers(init?.headers).get('x-dsh-auth-token')!)
      return await response(tokens.length)
    },
  })
  return { cache, tokens, refreshUsage, switchAccount: (next: PlatformSession | null) => { session = next } }
}

it('coalesces concurrent and late refusals for a key generation, including when the website gives the same key again', async () => {
  const gate = Promise.withResolvers<Response>()
  const { cache, tokens, refreshUsage } = fixture(count => count === 2 ? gate.promise : key())
  try {
    const rejected = (await cache.resolveBound())!
    const firstCheck = cache.reconcileQuota(rejected)
    const secondCheck = cache.reconcileQuota(rejected)
    const nextRequest = cache.resolveBound()
    expect(secondCheck).toBe(firstCheck)
    gate.resolve(key())
    await Promise.all([firstCheck, secondCheck, nextRequest])
    await cache.reconcileQuota(rejected)
    expect(tokens).toEqual([first.token, first.token])
    expect(refreshUsage.mock.calls).toEqual([[first.token]])
    expect((await nextRequest)?.key).toBe(rejected.key)
    expect(await nextRequest).not.toBe(rejected)
  } finally { await cache.dispose() }
})

it.each([null, second])('does not reconcile for a replaced or signed-out account (%o)', async (replacement) => {
  const { cache, tokens, refreshUsage, switchAccount } = fixture(() => key())
  try {
    const rejected = (await cache.resolveBound())!
    switchAccount(replacement)
    await cache.reconcileQuota(rejected)
    expect(tokens).toEqual([first.token])
    expect(refreshUsage).not.toHaveBeenCalled()
  } finally { await cache.dispose() }
})

it('retires a rejected key even if refreshing the account fails', async () => {
  const { cache, tokens, refreshUsage } = fixture(() => key())
  refreshUsage.mockRejectedValueOnce(new Error('wallet offline'))
  try {
    const rejected = (await cache.resolveBound())!
    await cache.reconcileQuota(rejected)
    await cache.reconcileQuota(rejected)
    expect(refreshUsage).toHaveBeenCalledTimes(1)
    expect(tokens).toHaveLength(1)
    expect(await cache.resolveBound()).not.toBe(rejected)
    expect(tokens).toHaveLength(2)
  } finally { await cache.dispose() }
})

it.each([first, second, null])('delivers a concurrent paid image after a quota refusal only to its original login (%o)', async (login) => {
  const { cache, tokens, refreshUsage, switchAccount } = fixture(() => key())
  const id = 'gm_' + '1'.repeat(64)
  const submit = { kind: 'image' as const, model: 'image', parameters: { prompt: 'sea', n: 1 }, attribution: {} }
  const sent = Promise.withResolvers<undefined>()
  const paid = Promise.withResolvers<Response>()
  const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (new Headers(init?.headers).get('idempotency-key') === id.slice(3)) {
      sent.resolve(undefined)
      return paid.promise
    }
    return Response.json({ error: { code: 'ACCOUNT_QUOTA' } }, { status: 402 })
  })
  try {
    const gateway = await gatewayMedia(cache, 'https://gateway.test/v1')
    const image = gateway.request(id, undefined, submit)
    await sent.promise
    await expect(gateway.request('gm_' + '2'.repeat(64), undefined, submit)).rejects.toMatchObject({ code: 'ACCOUNT_QUOTA' })
    expect(refreshUsage.mock.calls).toEqual([[first.token]])
    switchAccount(login)
    paid.resolve(Response.json({
      id, model: 'image', status: 'completed', data: [{ url: 'https://cdn.test/image.jpg' }],
      billing: { kind: 'image', status: 'charged', amount: 200, net_amount: 200 },
    }))
    if (login === first) {
      await expect(image).resolves.toMatchObject({ id, status: 'completed', billing: { net_amount: 200 } })
    } else {
      await expect(image).rejects.toMatchObject({ code: 'ABORTED' })
    }
    expect(tokens).toEqual([first.token])
    await expect(gateway.request('gm_' + '3'.repeat(64), undefined, submit)).rejects.toMatchObject({ code: 'ABORTED' })
    expect(requests).toHaveBeenCalledTimes(2)
  } finally {
    requests.mockRestore()
    await cache.dispose()
  }
})

it('does not retain receipt access after a credential rejection or clearing the login', async () => {
  const { cache } = fixture(() => key())
  try {
    const invalid = (await cache.resolveBound())!
    cache.reject(invalid)
    expect(await cache.isCurrent(invalid, 'receipt')).toBe(false)
    const exhausted = (await cache.resolveBound())!
    await cache.reconcileQuota(exhausted)
    expect(await cache.isCurrent(exhausted)).toBe(false)
    expect(await cache.isCurrent(exhausted, 'receipt')).toBe(true)
    cache.clear()
    expect(await cache.isCurrent(exhausted, 'receipt')).toBe(false)
  } finally { await cache.dispose() }
})

it.each([
  { data: { reason: 'no_quota' }, expected: 'ACCOUNT_QUOTA' },
  { data: { reason: 'no_quota', quota_available: 0.000001, quota_held: 0 }, expected: 'ACCOUNT_QUOTA_HELD' },
  { data: { reason: 'free_quota_exhausted', remaining_tokens: 8 }, expected: 'ACCOUNT_QUOTA_HELD' },
  { data: { reason: 'free_quota_exhausted', remaining_tokens: 0, quota_available: -3, quota_held: 2.99 }, expected: 'ACCOUNT_QUOTA' },
  { data: { reason: 'no_quota', remaining_tokens: 0, quota_held: 0.000001 }, expected: 'ACCOUNT_QUOTA_HELD' },
  { data: { reason: 'free_quota_exhausted', remaining_tokens: -3, quota_held: 12.5 }, expected: 'ACCOUNT_QUOTA_HELD' },
  { data: { reason: 'subscription_expired', remaining_tokens: 0, quota_held: 1 }, expected: 'ACCOUNT_QUOTA_HELD' },
  { data: { reason: 'no_quota', remaining_tokens: -3, quota_held: 3 }, expected: 'ACCOUNT_QUOTA' },
  { data: { reason: 'no_quota', remaining_tokens: 0, quota_held: '3' }, expected: 'ACCOUNT_QUOTA' },
  { data: { reason: 'no_quota', quota_held: 3 }, expected: 'ACCOUNT_QUOTA' },
  { data: { reason: 'no_access', remaining_tokens: 0, quota_held: 3 }, expected: 'HTTP_403' },
  { data: { reason: 'subscription_expired', remaining_tokens: 1, quota_held: 3 }, expected: 'HTTP_403' },
  { data: { reason: 'free_quota_exhausted', remaining_tokens: 0 }, expected: 'ACCOUNT_QUOTA' },
  { data: { reason: 'subscription_expired', remaining_tokens: 0 }, expected: 'ACCOUNT_QUOTA' },
  { data: { reason: 'subscription_expired', remaining_tokens: 100 }, expected: 'HTTP_403' },
  { data: { reason: 'no_access', remaining_tokens: 0 }, expected: 'HTTP_403' },
  { data: null, expected: 'HTTP_403' },
])('notifies current-account observers only for explicit 403 quota refusals ($data)', async ({ data, expected }) => {
  const { cache, refreshUsage, tokens } = fixture(() => Response.json({ code: 40300, data }, { status: 403 }))
  try {
    await Promise.all([0, 1].map(async () => {
      await expect(cache.resolveBound()).rejects.toMatchObject({ code: expected, failure: { status: 403 } })
    }))
    expect(tokens).toEqual([first.token])
    expect(refreshUsage.mock.calls).toEqual(expected === 'ACCOUNT_QUOTA' ? [[first.token]] : [])
  } finally { await cache.dispose() }
})

it.each([
  { reason: 'quota_held', expected: 'ACCOUNT_QUOTA_HELD' },
  { reason: 'gateway_busy', expected: 'RATE_LIMIT' },
])('keeps a temporary 429 $reason out of quota reconciliation', async ({ reason, expected }) => {
  const { cache, refreshUsage, tokens } = fixture(() => Response.json({ code: 42900, data: { reason } }, { status: 429 }))
  try {
    await expect(cache.resolveBound()).rejects.toMatchObject({ code: expected, failure: { status: 429 } })
    expect(tokens).toEqual([first.token])
    expect(refreshUsage).not.toHaveBeenCalled()
  } finally { await cache.dispose() }
})

it.each([
  { next: null, status: 403, data: { reason: 'no_quota' } },
  { next: second, status: 403, data: { reason: 'no_quota', quota_available: 0 } },
  { next: second, status: 403, data: { reason: 'no_quota', quota_available: 10 } },
  { next: second, status: 429, data: { reason: 'quota_held' } },
])('cancels a stale $status quota refusal after sign-out or login replacement', async ({ next, status, data }) => {
  const gate = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<undefined>()
  const { cache, refreshUsage, switchAccount } = fixture(() => {
    started.resolve(undefined)
    return gate.promise
  })
  try {
    const outcome = expect(cache.resolve()).rejects.toMatchObject({ code: 'ABORTED' })
    await started.promise
    switchAccount(next)
    gate.resolve(Response.json({ code: status * 100, data }, { status }))
    await outcome
    expect(refreshUsage).not.toHaveBeenCalled()
  } finally { await cache.dispose() }
})

it('recovers a temporary gateway key failure without invalidating the account balance', async () => {
  const { cache, tokens, refreshUsage } = fixture(count => count === 1 ? new Response(null, { status: 502 }) : key())
  try {
    vi.useFakeTimers()
    const pending = Promise.all([cache.resolve(), cache.resolve()])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await pending).toEqual(['same-persistent-key', 'same-persistent-key'])
    expect(tokens).toEqual([first.token, first.token])
    expect(refreshUsage).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
    await cache.dispose()
  }
})

it.each(['request', 'login'] as const)('bounds a pending %s login check and preserves the grant', async (use) => {
  const pending = Promise.withResolvers<PlatformSession | null>()
  const getPlatformSession = vi.fn(async (): Promise<PlatformSession | null> => first)
  const request = vi.fn(async () => key())
  const cache = new ModelKeyCache({ account: { getPlatformSession, refreshUsage: async () => {} }, timeoutMs: () => 30_000, request })
  try {
    const binding = await cache.resolveBound()
    if (!binding) throw new Error('Expected the test login')
    vi.useFakeTimers()
    getPlatformSession.mockReturnValueOnce(pending.promise)
    const result = expect(cache.isCurrent(binding, use)).rejects.toMatchObject({ code: 'ABORTED' })
    await vi.advanceTimersByTimeAsync(30_000)
    await result
    expect(await cache.isCurrent(binding, use)).toBe(true)
    getPlatformSession.mockRejectedValueOnce(new Error('Unavailable'))
    await expect(cache.isCurrent(binding, use)).rejects.toMatchObject({ code: 'ABORTED' })
    const controller = new AbortController()
    getPlatformSession.mockReturnValueOnce(pending.promise)
    const cancelled = cache.isCurrent(binding, use, controller.signal)
    controller.abort()
    await expect(cancelled).rejects.toBe(controller.signal.reason)
    expect(vi.getTimerCount()).toBe(0)
    expect(request).toHaveBeenCalledTimes(1)
  } finally {
    pending.resolve(null)
    vi.useRealTimers()
    await cache.dispose()
  }
})
