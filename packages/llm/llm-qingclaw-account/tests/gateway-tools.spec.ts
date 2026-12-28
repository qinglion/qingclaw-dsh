/** Route paid tool calls once, including before the gateway rollout. */
import { describe, expect, it, vi } from 'vitest'
import { gatewayTool } from '../src/gateway-tools.ts'
import { ModelKeyCache } from '../src/model-key.ts'

function setup(direct?: unknown) {
  const session = { origin: 'https://site.test', token: 'device', userId: null }
  const keys = new ModelKeyCache({
    account: { getPlatformSession: async () => session, refreshUsage: async () => {} },
    timeoutMs: () => 5000,
    request: async () => Response.json({ code: 0, data: { biz_code: 0, biz_data: { api_key: 'gateway', direct_tools: direct } } }),
  })
  const grant = { origin: session.origin, token: 'jwt', identity: Symbol() }
  const tokens = { resolveWithOrigin: vi.fn(async () => grant), reject: vi.fn() }
  const seen: Request[] = []
  const request: typeof fetch = async (url, init) => {
    seen.push(new Request(url, init))
    return new Response(null, { status: 403 })
  }
  return { keys, tokens, grant, seen, request }
}

const gateway = 'https://inference.test/v1'
const headers = { 'x-qingclaw-request-id': 'same-order' }

describe('desktop tool routing', () => {
  it.each(['ocr', 'asr', 'search', 'fetch'] as const)('keeps %s on the website for existing grants', async (operation) => {
    const { keys, tokens, seen, request } = setup()
    const tool = await gatewayTool(keys, tokens, gateway, operation)
    const result = await tool?.post(request, '{}', headers)
    expect(result?.status).toBe(403)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe('https://site.test/auth-api/v0/dsh/tools/' + operation)
    expect(seen[0]?.headers.get('authorization')).toBe('Bearer jwt')
    expect(seen[0]?.headers.has('x-dsh-auth-token')).toBe(false)
    await keys.dispose()
  })

  it.each([true, false])('checks the initiating login before choosing a tool route with direct access %s', async (direct) => {
    const { keys, tokens } = setup(direct)
    try {
      for (const original of [null, 'https://site.test\nprevious']) {
        await expect(gatewayTool(keys, tokens, gateway, 'asr', undefined, original)).rejects.toMatchObject({ code: 'ABORTED' })
      }
      expect(tokens.resolveWithOrigin).not.toHaveBeenCalled()
    } finally { await keys.dispose() }
  })

  it.each(['signed out', 'key cleared'])('stops before posting when the website grant becomes stale (%s)', async (state) => {
    const { keys, tokens, grant, seen, request } = setup()
    try {
      const resolveWithOrigin = async () => {
        if (state === 'signed out') return undefined
        keys.clear()
        return grant
      }
      const pending = gatewayTool(keys, { ...tokens, resolveWithOrigin }, gateway, 'search')
      await expect(pending.then(tool => tool?.post(request, '{}', headers))).rejects.toMatchObject({ code: 'ABORTED' })
      expect(seen).toHaveLength(0)
    } finally { await keys.dispose() }
  })

  it.each([
    ['rate_limited', 'RATE_LIMIT', '工具服务繁忙，请稍后重试。'],
    ['ACCOUNT_QUOTA_HELD', 'ACCOUNT_QUOTA_HELD', '额度暂被进行中的任务占用，请稍后重试。'],
  ])('reports HTTP 429 %s without retiring the key', async (reason, code, message) => {
    const { keys, tokens } = setup(true)
    try {
      const key = await keys.resolveBound()
      const tool = await gatewayTool(keys, tokens, gateway, 'search')
      const error = await tool?.failure(429, JSON.stringify({ error: { code: reason } }))
      expect(error).toMatchObject({ code, message, failure: { status: 429 } })
      expect(await keys.resolveBound()).toBe(key)
    } finally { await keys.dispose() }
  })

  it('never replays a rejected direct request on the website', async () => {
    const { keys, tokens, seen, request } = setup(true)
    const tool = await gatewayTool(keys, tokens, gateway, 'search')
    expect((await tool?.post(request, '{}', headers))?.status).toBe(403)
    await tool?.failure(403, '')
    expect(tokens.resolveWithOrigin).not.toHaveBeenCalled()
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe('https://inference.test/auth-api/v0/dsh/tools/search')
    expect(seen[0]?.headers.get('authorization')).toBe('Bearer gateway')
    await keys.dispose()
  })

  it('rejects string flags, allows JWT refresh and stops before uploading for a different login', async () => {
    const { keys, tokens, grant, seen, request } = setup('true')
    const tool = await gatewayTool(keys, tokens, gateway, 'ocr')
    await tool?.post(request, '{}', headers)
    tokens.resolveWithOrigin.mockResolvedValue({ ...grant, token: 'renewed' })
    await tool?.post(request, '{}', headers, undefined, true)
    tokens.resolveWithOrigin.mockResolvedValue({ ...grant, identity: Symbol() })
    await expect(tool?.post(request, '{}', headers, undefined, true)).rejects.toMatchObject({ code: 'ABORTED' })
    expect(seen.map(r => r.headers.get('authorization'))).toEqual(['Bearer jwt', 'Bearer renewed'])
    expect(seen.map(r => r.headers.get('x-qingclaw-request-id'))).toEqual(['same-order', 'same-order'])
    await tool?.failure(401, '')
    expect(tokens.reject).toHaveBeenCalledWith('renewed', grant.identity)
    await keys.dispose()
  })
})
