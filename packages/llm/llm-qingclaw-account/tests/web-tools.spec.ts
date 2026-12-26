/** QingClaw web retrieval provider mapping, failures, and registry lifecycle. */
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
