/** QingClaw web retrieval provider mapping, failures, and registry lifecycle. */
import { Buffer } from 'node:buffer'
import { BillingContext } from '../src/billing-context.ts'
import { Context } from '@deepseek-ai/cordis'
import type { DeepSeekAccount, PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as QingClawAccount from '../src/index.ts'
import { QINGCLAW_WEB_PROVIDER_ID, QingclawWebTools } from '../src/web-tools.ts'
import type { QingclawWebToolsDependencies } from '../src/web-tools.ts'

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function respond(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

function toolKeys() {
  return {
    resolveBound: async () => ({ key: 'gateway-key', sessionKey: 'session', directTools: true }),
    isCurrent: async () => true,
    reject: vi.fn(),
    reconcileQuota: vi.fn(async () => {}),
  }
}

function provider(overrides: Partial<QingclawWebToolsDependencies> = {}): QingclawWebTools {
  return new QingclawWebTools({
    baseURL: () => 'https://api.test/v1/',
    keys: toolKeys(),
    tokens: { resolveWithOrigin: async () => undefined, reject: vi.fn() },
    requestId: () => 'req-1',
    request: async () => respond({ results: [] }),
    ...overrides,
  })
}

describe('late tool rejection', () => {
  it.each([
    { direct: false, change: 'switch', status: 401 }, { direct: true, change: 'switch', status: 401 },
    { direct: false, change: 'regrant', status: 401 }, { direct: true, change: 'regrant', status: 401 },
    { direct: false, change: 'rotated', status: 401 }, { direct: false, change: 'switch', status: 403 },
    { direct: false, change: 'pending', status: 401 },
    { direct: false, change: 'none', status: 401 }, { direct: true, change: 'none', status: 401 },
  ])('only retires the issuing credential for HTTP $status ($change, direct=$direct)', async ({ direct, change, status }) => {
    const { ModelKeyCache } = await import('../src/model-key.ts')
    const { ModelTokenCache } = await import('../src/model-token.ts')
    const session = { origin: 'https://site.test', token: 'first-device', userId: null }
    const account = { getPlatformSession: async () => ({ ...session }), refreshUsage: async () => {} }
    const timeoutMs = () => 3_000
    const reply = (value: object) => respond({ code: 0, data: { biz_code: 0, biz_data: value } })
    const exp = Math.floor(Date.now() / 1000) + 900
    const jwt = Buffer.from(JSON.stringify({ exp })).toString('base64url')
    const exchangeKey = vi.fn(async () => reply({ api_key: 'shared-key', direct_tools: direct }))
    const exchanging = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const exchangeToken = vi.fn(async () => {
      if (change === 'pending' && session.token === 'second-device') {
        exchanging.resolve(undefined)
        await release.promise
      }
      const suffix = change === 'rotated' || change === 'pending' ? session.token : 'shared'
      return reply({ token: 'header.' + jwt + '.' + suffix, token_type: 'Bearer', expires_in: 900, expires_at: exp })
    })
    const keys = new ModelKeyCache({ account, timeoutMs, request: exchangeKey })
    const tokens = new ModelTokenCache({ account, timeoutMs, request: exchangeToken })
    const started = Promise.withResolvers<undefined>()
    const late = Promise.withResolvers<Response>()
    const request = vi.fn(async () => respond({ results: [] })).mockImplementationOnce(async () => {
      started.resolve(undefined)
      return late.promise
    })
    try {
      const tools = provider({ keys, tokens, request })
      const pending = tools.search({ query: 'first' })
      await started.promise
      if (change === 'regrant') { keys.clear(); tokens.clear() }
      if (change !== 'none' && change !== 'regrant') session.token = 'second-device'
      const second = tools.search({ query: 'second' })
      if (change === 'pending') await exchanging.promise
      else await expect(second).resolves.toMatchObject({ sources: [] })
      late.resolve(respond({}, status))
      await expect(pending).rejects.toMatchObject({ code: change === 'none' ? 'WEB_PROVIDER_ERROR' : 'WEB_ABORTED' })
      release.resolve(undefined)
      if (change === 'pending') await expect(second).resolves.toMatchObject({ sources: [] })
      await expect(tools.search({ query: 'third' })).resolves.toMatchObject({ sources: [] })
      expect(request).toHaveBeenCalledTimes(3)
      expect(exchangeKey).toHaveBeenCalledTimes(change === 'none' && !direct ? 1 : 2)
      expect(exchangeToken).toHaveBeenCalledTimes(direct ? 0 : 2)
    } finally {
      await tokens.dispose()
      await keys.dispose()
    }
  })
})

describe('concurrent QingClaw searches', () => {
  const settleReaders = () => new Promise<void>(resolve => setImmediate(resolve))

  function pending() {
    const ctx = new Context()
    contexts.push(ctx)
    const billing = new BillingContext(ctx)
    const step = {}
    const scope = vi.fn((): object | undefined => step)
    Object.assign(billing, { searchScope: scope })
    const requests: { signal: AbortSignal | null; body: string; finish: (response: Response) => void }[] = []
    const keys = toolKeys()
    let credential = { key: 'gateway-key', sessionKey: 'session', directTools: true }
    keys.resolveBound = async () => credential
    const renew = () => { credential = { ...credential, key: 'renewed-key' } }
    const tools = provider({
      billing, keys,
      request: (_input, init) => new Promise<Response>((finish) => {
        if (typeof init?.body !== 'string') throw new Error('Expected a JSON request payload')
        requests.push({ signal: init.signal ?? null, body: init.body, finish })
      }),
    })
    return { tools, requests, scope, keys, renew }
  }

  it.each([0, 1])('keeps the other reader when reader %i cancels', async (cancelled) => {
    const { tools, requests } = pending()
    const readers = [new AbortController(), new AbortController()]
    const searches = readers.map(reader => tools.search({ query: 'shared' }, reader.signal))
    await settleReaders()
    expect(requests).toHaveLength(1)
    readers[cancelled]!.abort()
    await expect(searches[cancelled]).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    expect(requests[0]!.signal?.aborted).toBe(false)
    requests[0]!.finish(respond({ results: [{ url: 'https://example.test/one' }] }))
    await expect(searches[1 - cancelled]).resolves.toMatchObject({ sources: [{ url: 'https://example.test/one' }] })
  })

  it('detaches an abandoned search without removing the new search on a late response', async () => {
    const { tools, requests } = pending()
    const stop = new AbortController()
    const query = { query: 'shared' }
    const first = Promise.allSettled([tools.search(query, stop.signal), tools.search(query, stop.signal)])
    await settleReaders()
    expect(requests).toHaveLength(1)
    stop.abort()
    expect(await first).toMatchObject([
      { status: 'rejected', reason: { code: 'WEB_ABORTED' } },
      { status: 'rejected', reason: { code: 'WEB_ABORTED' } },
    ])
    expect(requests[0]!.signal?.aborted).toBe(true)
    const fresh = tools.search(query)
    await settleReaders()
    requests[0]!.finish(respond({ results: [] }))
    await settleReaders()
    const sibling = tools.search(query)
    await settleReaders()
    expect(requests).toHaveLength(2)
    requests[1]!.finish(respond({ results: [{ url: 'https://example.test/new' }] }))
    for (const result of await Promise.all([fresh, sibling])) expect(result.sources[0]?.url).toBe('https://example.test/new')
  })

  it('checks both readers again before delivering a response from the old login', async () => {
    const { tools, requests, keys } = pending()
    const searches = Promise.allSettled([tools.search({ query: 'a' }), tools.search({ query: 'a' })])
    await settleReaders()
    expect(requests).toHaveLength(1)
    keys.isCurrent = vi.fn(async () => false)
    requests[0]!.finish(respond({ results: [{ url: 'https://example.test/old' }] }))
    expect(await searches).toMatchObject([
      { status: 'rejected', reason: { code: 'WEB_ABORTED' } },
      { status: 'rejected', reason: { code: 'WEB_ABORTED' } },
    ])
    expect(keys.isCurrent).toHaveBeenCalledTimes(2)
  })

  it('separates a renewed credential from an outstanding unauthorized request', async () => {
    const { tools, requests, renew } = pending()
    const stale = tools.search({ query: 'shared' })
    await settleReaders()
    renew()
    const fresh = tools.search({ query: 'shared' })
    await settleReaders()
    expect(requests).toHaveLength(2)
    requests[0]!.finish(respond({}, 401))
    requests[1]!.finish(respond({ results: [] }))
    await expect(stale).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    await expect(fresh).resolves.toMatchObject({ sources: [] })
  })

  it('does not send after the original step ends during credential lookup', async () => {
    const { tools, requests, scope, keys } = pending()
    const resolve = keys.resolveBound
    keys.resolveBound = async () => {
      scope.mockReturnValue(undefined)
      return resolve()
    }
    const stale = tools.search({ query: 'private' })
    const failed = expect(stale).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    await settleReaders()
    for (const { finish } of requests) finish(respond({ results: [] }))
    await failed
    expect(requests).toHaveLength(0)
  })

  it('does not return a search or page to a replacement step', async () => {
    const { tools, requests, scope } = pending()
    const pendingResults = Promise.allSettled([
      tools.search({ query: 'private' }), tools.fetch({ url: 'https://example.test/one' }),
    ])
    await settleReaders()
    scope.mockReturnValue({})
    for (const { finish } of requests) finish(respond({ results: [], content: 'old page' }))
    expect(await pendingResults).toMatchObject([
      { status: 'rejected', reason: { code: 'WEB_ABORTED' } },
      { status: 'rejected', reason: { code: 'WEB_ABORTED' } },
    ])
  })

  it('does not report a quota failure from a different login', async () => {
    const { tools, requests, keys } = pending()
    const old = tools.search({ query: 'private' })
    await settleReaders()
    keys.isCurrent = async () => false
    requests[0]!.finish(respond({ error: { message: 'old account' } }, 402))
    await expect(old).rejects.toMatchObject({ code: 'WEB_ABORTED' })
  })

  it('preserves the original payload and respects the body limit when matching query whitespace', async () => {
    const { tools, requests } = pending()
    const first = '\u0085shared '
    const oversized = ' '.repeat(128 * 1024) + 'shared'
    const queries = [first, 'shared', '\uFEFFshared', oversized]
    const work = Promise.all(queries.map(query => tools.search({ query })))
    await settleReaders()
    expect(requests).toHaveLength(3)
    expect(requests.map(request => (JSON.parse(request.body) as { query: string }).query))
      .toEqual([first, '\uFEFFshared', oversized])
    for (const { finish } of requests) finish(respond({ results: [] }))
    await work
  })

  it('keeps independent steps, unscoped calls, different options and fetches separate', async () => {
    const { tools, requests, scope } = pending()
    const query = { query: 'a' }
    const searches = [tools.search(query), tools.search({ ...query, includeContent: true }),
      tools.search({ ...query, maxResults: 4 }), tools.search({ ...query, originalQuestion: 'other' }),
      tools.search({ ...query, localization: '192.0.2.2' })]
    await settleReaders()
    scope.mockReturnValue({})
    searches.push(tools.search(query))
    await settleReaders()
    scope.mockReturnValue(undefined)
    searches.push(tools.search(query), tools.search(query))
    const reads = [tools.fetch({ url: 'https://example.test' }), tools.fetch({ url: 'https://example.test' })]
    await settleReaders()
    expect(requests).toHaveLength(10)
    for (const { finish } of requests) finish(respond({ results: [], content: 'ok' }))
    const finished = await Promise.allSettled([...searches, ...reads])
    expect(finished.slice(0, 6)).toMatchObject(Array.from({ length: 6 }, () =>
      ({ status: 'rejected', reason: { code: 'WEB_ABORTED' } })))
    expect(finished.slice(6).every(result => result.status === 'fulfilled')).toBe(true)
  })

  it('returns a shared quota failure once and allows a later new request', async () => {
    const { tools, requests, keys } = pending()
    const query = { query: 'a' }
    const failed = Promise.allSettled([tools.search(query), tools.search(query)])
    await settleReaders()
    expect(requests).toHaveLength(1)
    requests[0]!.finish(respond({ error: { message: 'quota' } }, 402))
    expect(await failed).toMatchObject([
      { status: 'rejected', reason: { code: 'WEB_PROVIDER_QUOTA' } },
      { status: 'rejected', reason: { code: 'WEB_PROVIDER_QUOTA' } },
    ])
    expect(keys.reconcileQuota).toHaveBeenCalledTimes(1)
    const fresh = tools.search(query)
    await settleReaders()
    expect(requests).toHaveLength(2)
    requests[1]!.finish(respond({ results: [] }))
    await expect(fresh).resolves.toMatchObject({ sources: [] })
  })
})

describe('QingclawWebTools.search', () => {
  it('sends only the account gateway key and maps every source field', async () => {
    const seen: { url: string; init: RequestInit }[] = []
    const tools = provider({
      request: async (input, init) => {
        seen.push({ url: new Request(input).url, init: init ?? {} })
        return respond({ results: [ {
          url: 'https://a.test/x', title: 'A', snippet: 'short', summary: 'long', date: '2026-01-02T03:04:05Z',
        } ] })
      },
    })

    await expect(tools.search({ query: 'hello', maxResults: 3 })).resolves.toEqual({
      sources: [ { url: 'https://a.test/x', title: 'A', snippet: 'short', summary: 'long', publishedAt: '2026-01-02T03:04:05Z' } ],
      truncated: false,
    })

    expect(seen[0]!.url).toBe('https://api.test/auth-api/v0/dsh/tools/search')
    const headers = new Headers(seen[0]!.init.headers)
    expect(headers.get('authorization')).toBe('Bearer gateway-key')
    expect(headers.get('x-qingclaw-request-id')).toBe('req-1')
    expect(headers.get('content-type')).toBe('application/json')
    expect(await new Response(seen[0]!.init.body).json()).toEqual({ query: 'hello', count: 3, need_content: false })
    expect(seen[0]!.init.redirect).toBe('error')
  })

  it('defaults and caps the result count and omits absent source fields', async () => {
    const bodies: unknown[] = []
    const tools = provider({
      request: async (_input, init) => {
        bodies.push(await new Response(init?.body).json())
        return respond({ results: [ { url: 'https://a.test' }, { url: '' } ] })
      },
    })

    await expect(tools.search({ query: 'a' })).resolves.toEqual({ sources: [ { url: 'https://a.test' } ], truncated: false })
    await tools.search({ query: 'b', maxResults: 90 })

    expect(bodies).toEqual([
      { query: 'a', count: 10, need_content: false },
      { query: 'b', count: 50, need_content: false },
    ])
  })

  it('uses requested page text with source metadata and falls back to a summary on empty pages', async () => {
    const tools = provider({
      request: async (_input, init) => {
        if (typeof init?.body !== 'string') throw new Error('Expected a JSON search body')
        expect(JSON.parse(init.body)).toEqual({
          query: 'source', count: 10, need_content: true, ori_question: 'public question', localization: '192.0.2.1',
        })
        return respond({ results: [
          { url: 'https://a.test', content: 'article text', title: 'Article', summary: 'snippet' },
          { url: 'https://b.test', content: '', summary: 'excerpt' },
        ] })
      },
    })
    expect(await tools.search({ query: 'source', includeContent: true, originalQuestion: 'public question', localization: '192.0.2.1' }))
      .toEqual({ sources: [{ url: 'https://a.test', title: 'Article', summary: 'article text' },
        { url: 'https://b.test', summary: 'excerpt' }], truncated: false })
  })

  it('rejects a payload that is not a search result', async () => {
    const tools = provider({ request: async () => respond({ results: 'nope' }) })

    await expect(tools.search({ query: 'a' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR', message: 'QingClaw web retrieval returned an unexpected search payload.',
    })
  })
})

describe('QingclawWebTools.fetch', () => {
  it('maps the page Markdown to a text result', async () => {
    const seen: string[] = []
    const tools = provider({
      request: async (input, init) => {
        seen.push(`${new Request(input).url} ${await new Response(init?.body).text()}`)
        return respond({ title: 'T', content: '# Heading' })
      },
    })

    await expect(tools.fetch({ url: 'https://a.test/page' })).resolves.toEqual({
      url: 'https://a.test/page', statusCode: 200, body: { kind: 'text', content: '# Heading' }, truncated: false,
    })
    expect(seen).toEqual([ 'https://api.test/auth-api/v0/dsh/tools/fetch {"url":"https://a.test/page"}' ])
  })

  it('rejects a payload without page content', async () => {
    const tools = provider({ request: async () => respond({ title: 'T' }) })

    await expect(tools.fetch({ url: 'https://a.test' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR', message: 'QingClaw web retrieval returned an unexpected page payload.',
    })
  })
})

describe('QingclawWebTools failures', () => {
  it('requires a signed-in account', async () => {
    const tools = provider({ keys: { ...toolKeys(), resolveBound: async () => undefined } })

    await expect(tools.search({ query: 'a' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_CREDENTIAL_MISSING',
    })
  })

  it('reports a transport failure and an aborted call differently', async () => {
    const failing = provider({ request: async () => { throw new Error('offline') } })
    await expect(failing.search({ query: 'a' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })

    const controller = new AbortController()
    controller.abort()
    const aborted = provider({ request: async () => { throw new Error('stopped') } })
    await expect(aborted.search({ query: 'a' }, controller.signal)).rejects.toMatchObject({ code: 'WEB_ABORTED' })
  })

  it('rejects a non-JSON body', async () => {
    const tools = provider({ request: async () => new Response('not json', { status: 200 }) })

    await expect(tools.search({ query: 'a' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
    })
  })

  it.each(['search', 'fetch'] as const)('does not claim the entire batch was submitted on a %s conflict', async (operation) => {
    const request = vi.fn(async () => respond({ error: { code: 'duplicate_request' } }, 409))
    const tools = provider({ request })
    const pending = operation === 'search' ? tools.search({ query: 'a' }) : tools.fetch({ url: 'https://a.test' })
    await expect(pending).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR', message: '检索请求发生冲突。请逐项核对处理进度和扣费记录，不要自动重试。',
      cause: { code: 'HTTP_409' },
    })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('surfaces the gateway error message and marks a quota refusal', async () => {
    const refused = provider({ request: async () => respond({ error: { message: '额度不足' } }, 402) })
    await expect(refused.search({ query: 'a' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_QUOTA', message: '额度不足' })

    const failed = provider({ request: async () => respond({ error: { message: '检索服务暂时不可用' } }, 502) })
    await expect(failed.search({ query: 'a' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR', message: '检索服务暂时不可用' })

    const opaque = provider({ request: async () => respond({}, 500) })
    await expect(opaque.search({ query: 'a' })).rejects.toMatchObject({
      message: 'QingClaw tool request failed: 500',
    })
  })

  it.each([
    [401, 'unauthorized', 1, 0],
    [402, 'ACCOUNT_QUOTA', 0, 1],
    [402, 'ACCOUNT_QUOTA_HELD', 0, 0],
    [429, 'ACCOUNT_QUOTA_HELD', 0, 0],
    [503, 'offline', 0, 0],
  ] as const)('handles %i %s without forwarding or replay', async (status, code, rejects, refreshes) => {
    const keys = toolKeys()
    const request = vi.fn(async () => respond({ error: { code } }, status))
    const tools = provider({ keys, request })
    await expect(tools.fetch({ url: 'https://a.test' })).rejects.toMatchObject({
      code: refreshes ? 'WEB_PROVIDER_QUOTA' : 'WEB_PROVIDER_ERROR',
    })
    expect(keys.reject).toHaveBeenCalledTimes(rejects)
    expect(keys.reconcileQuota).toHaveBeenCalledTimes(refreshes)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('uses the global transport and a random request id by default', async () => {
    let header: string | null = null
    vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => {
      header = new Headers(init?.headers).get('x-qingclaw-request-id')
      return respond({ results: [] })
    })
    const tools = new QingclawWebTools({
      baseURL: () => 'https://api.test/v1', keys: toolKeys(),
      tokens: { resolveWithOrigin: async () => undefined, reject: vi.fn() },
    })

    await tools.search({ query: 'a' })

    expect(header).toMatch(/^[0-9a-f-]{36}$/u)
  })
})

describe('registration', () => {
  it('registers both capabilities and releases them on disposal', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const search: unknown[] = []
    const fetchProviders: unknown[] = []
    ctx.provide('web', {
      registerSearchProvider: (entry: unknown) => {
        search.push(entry)
        return () => { search.splice(search.indexOf(entry), 1) }
      },
      registerFetchProvider: (entry: unknown) => {
        fetchProviders.push(entry)
        return () => { fetchProviders.splice(fetchProviders.indexOf(entry), 1) }
      },
    } as never)
    await ctx.plugin(LlmRuntime)
    const session: PlatformSession = { origin: 'https://platform.test', token: 'device', userId: null }
    const account: Pick<DeepSeekAccount, 'getPlatformSession' | 'refreshUsage' | 'resolveRequestCredential'> = {
      getPlatformSession: async () => session,
      refreshUsage: async () => {},
      resolveRequestCredential: async () => ({
        headers: {}, revoked: new AbortController().signal, reject: async () => {},
      }),
    }
    ctx.provide('deepseekAccount', account as DeepSeekAccount)
    ctx.provide('tools', { register: () => () => {} } as never)

    const requests: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      requests.push(req.url)
      if (req.url === 'https://platform.test/auth-api/v0/dsh/model_key' && requests.length === 1) {
        return respond({ code: 0, data: { biz_code: 0, biz_data: { direct_tools: true, api_key: 'shared-gateway-key' } } })
      }
      expect(new URL(req.url).origin).toBe('https://gateway.test')
      expect(req.headers.get('authorization')).toBe('Bearer shared-gateway-key')
      expect(req.headers.has('x-dsh-auth-token')).toBe(false)
      expect(req.credentials).toBe('omit')
      return respond(req.url.endsWith('/search') ? { results: [] } : { content: 'ok' })
    })
    await ctx.plugin(QingClawAccount, { baseURL: 'https://gateway.test/v1', catalogURL: 'https://platform.test/models' })
    await Promise.all([
      (search[0] as QingclawWebTools).search({ query: 'hello' }),
      (fetchProviders[0] as QingclawWebTools).fetch({ url: 'https://a.test' }),
    ])
    expect(requests).toHaveLength(3)
    expect(requests.slice(1).sort()).toEqual([
      'https://gateway.test/auth-api/v0/dsh/tools/fetch',
      'https://gateway.test/auth-api/v0/dsh/tools/search',
    ])

    expect(search).toHaveLength(1)
    expect(fetchProviders).toHaveLength(1)
    expect((search[0] as { id: string }).id).toBe(QINGCLAW_WEB_PROVIDER_ID)
    await ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(ctx), 1)
    expect(search).toHaveLength(0)
    expect(fetchProviders).toHaveLength(0)
  })
})
