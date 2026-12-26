/** Per-step usage reporting: one post per step, no blocking, failures only logged. */
import { Context } from '@deepseek-ai/cordis'
import type { DeepSeekAccount, PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { afterEach, expect, it, vi } from 'vitest'
import { ChatOrder } from '../src/billing-context.ts'
import { installUsageReport } from '../src/usage-report.ts'

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function fixture(options: { signedIn?: boolean } = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  const session: PlatformSession | null = options.signedIn === false
    ? null
    : { origin: 'https://platform.test', token: 'device-token', userId: null }
  const account: Pick<DeepSeekAccount, 'getPlatformSession' | 'refreshUsage'> = {
    getPlatformSession: async () => session,
    refreshUsage: async () => {},
  }
  ctx.provide('deepseekAccount', account as DeepSeekAccount)
  const orders = new Map<string, ChatOrder>()
  installUsageReport(ctx, 'deepseek-account', {
    orderFor(chat, turn, step) {
      const key = [chat.id, turn, step].join(':')
      if (!orders.has(key)) orders.set(key, new ChatOrder('https://platform.test\ndevice-token'))
      return orders.get(key)
    },
  })
  const emit = (data: object, provider = 'deepseek-account', id = 'sess-1', model: string | null = 'deepseek-v4.1-flash') => {
    const chat = { id, requestContext: () => ({ provider, model }) }
    ctx.emit('session/event', chat as never, { type: 'assistant/message', data } as never)
  }
  const usage = {
    inputTokens: 10, outputTokens: 20, cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 5,
  }
  return { ctx, emit, usage }
}

function reportBody(body: RequestInit['body']): unknown {
  if (typeof body !== 'string') throw new Error('Expected a JSON report body')
  return JSON.parse(body)
}

function ok(): Response {
  return new Response('{}', { status: 200 })
}

it('reports one completed step with its exact token accounting', async () => {
  const calls: { url: string; init: RequestInit }[] = []
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: input instanceof Request ? input.url : String(input), init: init ?? {} })
    return ok()
  })
  const { emit, usage } = fixture()

  emit({ turn: 1, step: 2, usage })

  await vi.waitFor(() => { expect(calls).toHaveLength(1) })
  expect(calls[0]!.url).toBe('https://platform.test/auth-api/v0/dsh/model/usage')
  expect(new Headers(calls[0]!.init.headers).get('x-dsh-auth-token')).toBe('device-token')
  const body = reportBody(calls[0]!.init.body)
  expect(body).toMatchObject({
    request_id: 'sess-1:1:2',
    session_id: 'sess-1',
    model: 'deepseek-v4.1-flash',
    usage: {
      input_tokens: 10,
      output_tokens: 20,
      cache_read_input_tokens: 3,
      cache_creation_input_tokens: 4,
      output_tokens_details: { thinking_tokens: 5 },
    },
  })
  expect(body).toHaveProperty('occurred_at', expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u))
})

it('reports each step once and ignores other routes, missing usage, and missing models', async () => {
  const calls: unknown[] = []
  vi.stubGlobal('fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    calls.push(reportBody(init?.body))
    return ok()
  })
  const { emit, usage } = fixture()

  emit({ turn: 1, step: 1, usage })
  emit({ turn: 1, step: 1, usage })
  emit({ turn: 1, step: 2, usage })
  emit({ turn: 2, step: 1, usage }, 'another-provider')
  emit({ turn: 2, step: 1 })

  await vi.waitFor(() => { expect(calls).toHaveLength(2) })
  expect(calls).toMatchObject([{ request_id: 'sess-1:1:1' }, { request_id: 'sess-1:1:2' }])
})

it('does not consume a step when the request context has no usable model', async () => {
  const fetch = vi.fn(async () => ok())
  vi.stubGlobal('fetch', fetch)
  const { emit, usage } = fixture()
  const step = { turn: 1, step: 1, usage }
  emit(step, 'deepseek-account', 'sess-1', null)
  await Promise.resolve()
  expect(fetch).not.toHaveBeenCalled()
  emit(step)
  await vi.waitFor(() => { expect(fetch).toHaveBeenCalledOnce() })
})

it('skips reporting while signed out', async () => {
  const fetchMock = vi.fn(async () => ok())
  vi.stubGlobal('fetch', fetchMock)
  const { emit, usage } = fixture({ signedIn: false })

  emit({ turn: 1, step: 1, usage })

  await new Promise(resolve => setTimeout(resolve, 0))
  expect(fetchMock).not.toHaveBeenCalled()
})

it('logs a rejected report without throwing into the turn', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { emit, usage } = fixture()
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 500 }))

  emit({ turn: 1, step: 1, usage })
  await vi.waitFor(() => { expect(warn).toHaveBeenCalled() })
  expect(String(warn.mock.calls[0]![1])).toContain('HTTP 500')

  vi.stubGlobal('fetch', async () => { throw new Error('offline') })
  emit({ turn: 1, step: 2, usage })
  await vi.waitFor(() => { expect(warn).toHaveBeenCalledTimes(2) })
  expect(String(warn.mock.calls[1]![1])).toContain('offline')
})

it('does not log a report cancelled by disposal', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { ctx, emit, usage } = fixture()
  vi.stubGlobal('fetch', (_input: string | URL | Request, init?: RequestInit) => new Promise((_resolve, reject) => {
    if (init?.signal?.aborted === true) { reject(new Error('aborted')); return }
    init?.signal?.addEventListener('abort', () => { reject(new Error('aborted')) })
  }))

  emit({ turn: 1, step: 1, usage })
  await ctx.fiber.dispose()
  contexts.splice(contexts.indexOf(ctx), 1)
  await new Promise(resolve => setTimeout(resolve, 0))

  expect(warn).not.toHaveBeenCalled()
})

it('never sends a completed step to a login selected while that step was streaming', async () => {
  const fetchMock = vi.fn(async () => ok())
  vi.stubGlobal('fetch', fetchMock)
  const { ctx, emit, usage } = fixture()
  vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue({
    origin: 'https://platform.test', token: 'replacement-device-token', userId: null,
  })
  emit({ turn: 1, step: 1, usage })
  await Promise.resolve()
  expect(fetchMock).not.toHaveBeenCalled()
})
