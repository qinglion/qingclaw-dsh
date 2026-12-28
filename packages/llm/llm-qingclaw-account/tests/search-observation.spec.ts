/** Observe paid search dispatches independently of retrieval, billing and manual feedback. */
import { Buffer } from 'node:buffer'
import { Context } from '@deepseek-ai/cordis'
import type { DeepSeekAccount, PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { WebSearchProvider } from '@deepseek-ai/dsh-web'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { BillingContext } from '../src/billing-context.ts'
import * as Account from '../src/index.ts'

const instances: Context[] = []
const platform = 'https://qingclaw.com'
afterEach(async () => {
  for (const ctx of instances.splice(0)) await ctx.fiber.dispose()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function setup(direct = true, origin = platform, enabled = true) {
  vi.stubEnv('QINGCLAW_AUTO_DIAGNOSTICS', enabled ? '1' : '0')
  vi.stubEnv('DSH_TELEMETRY_DISABLED', undefined)
  vi.stubEnv('DSH_CLIENT_VERSION', '0.4.0-rc.1')
  const ctx = new Context()
  instances.push(ctx)
  const providers: WebSearchProvider[] = []
  ctx.provide('web', {
    registerSearchProvider: (entry: WebSearchProvider) => {
      providers.push(entry)
      return () => { providers.pop() }
    },
    registerFetchProvider: () => () => {},
  } as never)
  await ctx.plugin(LlmRuntime)
  const session: PlatformSession = { origin, token: 'device-A', userId: null }
  const login = vi.fn(async () => ({ ...session }))
  const account: Pick<DeepSeekAccount, 'getPlatformSession' | 'refreshUsage' | 'resolveRequestCredential'> = {
    getPlatformSession: login,
    refreshUsage: async () => {},
    resolveRequestCredential: async () => ({ headers: {}, revoked: new AbortController().signal, reject: async () => {} }),
  }
  ctx.provide('deepseekAccount', account as DeepSeekAccount)
  ctx.provide('tools', { register: () => () => {} } as never)
  const posts: Request[] = []
  const reports: Request[] = []
  const key = () => Response.json({ code: 0, data: { biz_code: 0, biz_data: { direct_tools: direct, api_key: 'private-key' } } })
  const gateway = vi.fn(async (_req: Request) => Response.json({ results: [] }))
  const receive = vi.fn(async (_req: Request): Promise<Response> => new Response(null, { status: 422 }))
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    const url = new URL(req.url)
    if (url.pathname === '/auth-api/v0/dsh/model_key') return key()
    if (url.pathname === '/auth-api/v0/dsh/model_token') {
      const exp = Math.floor(Date.now() / 1000) + 900
      const token = 'a.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.c'
      return Response.json({ code: 0, data: { biz_code: 0, biz_data: { token, token_type: 'Bearer', expires_in: 900, expires_at: exp } } })
    }
    if (url.pathname === '/auth-api/v0/dsh/tools/search') {
      posts.push(req)
      return gateway(req)
    }
    reports.push(req)
    return receive(req)
  })
  await ctx.plugin(Account, { baseURL: 'https://gateway.test/v1', catalogURL: origin + '/models' })
  const search = (query = 'private-query', signal?: AbortSignal) => providers[0]!.search({
    query, originalQuestion: 'private-prompt', includeContent: true,
  }, signal)
  const burst = async (count: number, unique = false) => {
    for (let i = 0; i < count; i++) await search(unique ? 'private-query-' + String(i) : undefined)
  }
  return { ctx, session, posts, reports, gateway, receive, search, login, burst }
}

describe('search observations', () => {
  it('sends one aggregate at five repeated dispatches and does not retry the searches on an unsupported website', async () => {
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now)
    const { burst, reports, posts } = await setup()
    await burst(5)
    expect(reports).toHaveLength(0)
    await burst(1)
    expect(reports).toHaveLength(1)
    const req = reports[0]!
    expect(req.url).toBe(platform + '/auth-api/v0/dsh/feedback')
    expect(req.headers.get('x-dsh-auth-token')).toBe('device-A')
    expect(req.headers.has('authorization')).toBe(false)
    expect(req.redirect).toBe('error')
    const body = await req.text()
    expect(body).not.toMatch(/private|device-A|https:|token|session|query|hash|fingerprint/u)
    const { submission_id } = z.object({ submission_id: z.uuidv4() }).parse(JSON.parse(body))
    expect(JSON.parse(body)).toEqual({
      category: 'diagnostic', submission_id,
      diagnostics: {
        platform: process.platform, version: '0.4.0-rc.1', arch: process.arch,
        events: [{
          at: now, category: 'search', phase: 'frequency', outcome: 'observed',
          operation_id: posts[5]!.headers.get('x-qingclaw-request-id'), duration_ms: 0,
          reason: 'repeat', dispatched: 6, repeated: 5, same_step: 0, shared: 0, unscoped: 6,
          subagent: 0, relayed: 0, ok: 6, rejected: 0, transport: 0, cancelled: 0, pending: 0,
        }],
      },
    })
    await burst(49)
    expect(posts).toHaveLength(55)
    expect(reports).toHaveLength(1)
  })

  it('counts unique website dispatches at the volume threshold', async () => {
    const { burst, reports, posts, search } = await setup(false)
    await burst(39, true)
    expect(reports).toHaveLength(0)
    await search('one more')
    expect(posts).toHaveLength(40)
    expect(reports).toHaveLength(1)
    expect(await reports[0]!.json()).toMatchObject({ diagnostics: { events: [{
      reason: 'volume', dispatched: 40, repeated: 0, relayed: 40, ok: 40,
    }] } })
  })

  it.each(['disabled', 'telemetry', 'unofficial', 'login changed', 'signed out'])('drops observations for %s', async (mode) => {
    const { ctx, burst, session, reports, posts } = await setup(true, mode === 'unofficial' ? 'https://platform.test' : platform, mode !== 'disabled')
    if (mode === 'telemetry') vi.stubEnv('DSH_TELEMETRY_DISABLED', '1')
    await burst(5)
    if (mode === 'login changed') Object.assign(session, { token: 'device-B' })
    if (mode === 'signed out') ctx.emit('deepseek-account/signed-out')
    await burst(1)
    expect(posts).toHaveLength(6)
    expect(reports).toHaveLength(0)
  })

  it('distinguishes coalesced readers, repeated queries on a later step and a child agent', async () => {
    const { burst, search, posts, reports } = await setup()
    const scope = vi.spyOn(BillingContext.prototype, 'searchScope').mockReturnValue({})
    const child = vi.spyOn(BillingContext.prototype, 'searchFromSubagent').mockReturnValue(false)
    await Promise.all([search(' private-query '), search(), search()])
    expect(posts).toHaveLength(1)
    await burst(2)
    scope.mockReturnValue({})
    child.mockReturnValue(true)
    await burst(3)
    expect(posts).toHaveLength(6)
    expect(reports).toHaveLength(1)
    expect(await reports[0]!.json()).toMatchObject({ diagnostics: { events: [{
      reason: 'repeat', dispatched: 6, repeated: 5, same_step: 4, unscoped: 0, subagent: 3, shared: 2,
    }] } })
  })

  it('records HTTP responses, transport failures, aborts and in-flight work separately', async () => {
    const { search, reports, posts, gateway } = await setup()
    const first = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<undefined>()
    gateway.mockImplementationOnce(async () => { started.resolve(undefined); return first.promise })
    const pending = search()
    await started.promise
    try {
      gateway.mockResolvedValueOnce(Response.json({}, { status: 409 }))
      await expect(search()).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
      gateway.mockRejectedValueOnce(new Error('private-error'))
      await expect(search()).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
      const stop = new AbortController()
      gateway.mockImplementationOnce(async () => { stop.abort(); throw stop.signal.reason })
      await expect(search(undefined, stop.signal)).rejects.toMatchObject({ code: 'WEB_ABORTED' })
      await search()
      await search()
      expect(reports).toHaveLength(1)
      expect(await reports[0]!.json()).toMatchObject({ diagnostics: { events: [{
        reason: 'repeat', dispatched: 6, repeated: 5, ok: 2, rejected: 1, transport: 1, cancelled: 1, pending: 1,
      }] } })
    } finally {
      first.resolve(Response.json({ results: [] }))
      await pending
    }
    expect(posts).toHaveLength(6)
    expect(reports).toHaveLength(1)
  })

  it('expires the first dispatch at exactly ten minutes and permits a later independent window', async () => {
    const { burst, reports } = await setup()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    await burst(5)
    clock.mockReturnValue(Date.now() + 600_000)
    await burst(1)
    expect(reports).toHaveLength(0)
    await burst(5)
    expect(reports).toHaveLength(1)
    clock.mockReturnValue(Date.now() + 599_999)
    await burst(5)
    expect(reports).toHaveLength(1)
    clock.mockReturnValue(Date.now() + 1)
    await burst(1)
    expect(reports).toHaveLength(2)
    expect(await reports[1]!.json()).toMatchObject({ diagnostics: { events: [{ duration_ms: 1, dispatched: 6, repeated: 5 }] } })
  })

  it('keeps sending searches if the isolated observation is rejected by the transport', async () => {
    const { receive, reports, burst, posts } = await setup()
    receive.mockRejectedValueOnce(new Error('offline'))
    await burst(9)
    expect(posts).toHaveLength(9)
    expect(reports).toHaveLength(1)
  })

  it('aborts an in-flight diagnostic on logout without replaying the triggering query', async () => {
    const { ctx, receive, reports, posts, burst } = await setup()
    receive.mockImplementationOnce(req => new Promise<Response>((_resolve, reject) => {
      req.signal.addEventListener('abort', () => { reject(new Error('diagnostic aborted')) }, { once: true })
    }))
    await burst(6)
    expect(reports[0]?.signal.aborted).toBe(false)
    ctx.emit('deepseek-account/signed-out')
    expect(reports[0]?.signal.aborted).toBe(true)
    expect(posts).toHaveLength(6)
  })
})
