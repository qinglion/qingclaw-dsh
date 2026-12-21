import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { installOcrPolicy, selectOcrPolicy } from '../src/ocr-policy.ts'

const packaged = { revision: 1, maxRenderEdge: 3200, cloudTimeoutMs: 90_000 }
const tuned = { schema: 1, revision: 3, enabled: true, max_render_edge: 2800, cloud_timeout_ms: 75_000 }
const resolved = { revision: 3, maxRenderEdge: 2800, cloudTimeoutMs: 75_000 }
const contexts: Context[] = []
const origin = 'https://qingclaw.com'
const hour = 3_600_000
let dir: string
let path: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'qc-ocr-policy-'))
  path = join(dir, 'qingclaw-ocr-policy-v1.json')
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(tuned)))
})

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.unstubAllGlobals()
  await rm(dir, { recursive: true, force: true })
})

function mount(timeout = 90_000, site = origin, profile = true) {
  const ctx = new Context()
  contexts.push(ctx)
  if (profile) ctx.provide('profileContext', { dir })
  const session = vi.fn(async () => ({ origin: site, token: 'must-not-send' }))
  ctx.provide('deepseekAccount', { getPlatformSession: session })
  const resolve = installOcrPolicy(ctx, timeout)
  return { resolve, session, ctx }
}

async function seed(policy: unknown, age = 0) {
  await writeFile(path, JSON.stringify({ checkedAt: Date.now() - age, policy }))
}

it('runs the first document before the refresh and uses one credential-free official request for subsequent reads', async () => {
  const reply = Promise.withResolvers<Response>()
  const request = vi.fn<typeof fetch>(() => reply.promise)
  vi.stubGlobal('fetch', request)
  const { resolve } = mount()
  expect(await Promise.all([resolve('auto'), resolve('cloud')])).toEqual([packaged, packaged])
  await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(1) })
  const [url, options] = request.mock.calls[0]!
  expect(url).toBe(origin + '/auth-api/v0/dsh/ocr_policy')
  expect(options).toMatchObject({ credentials: 'omit', redirect: 'error' })
  expect([...new Headers(options?.headers).entries()]).toEqual([['accept', 'application/json']])
  expect(options?.body).toBeUndefined()
  reply.resolve(Response.json(tuned))
  await vi.waitFor(async () => { expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ policy: tuned }) })
  expect(await resolve('cloud')).toEqual(resolved)
  expect(request).toHaveBeenCalledTimes(1)
  const offline = mount(45_000)
  expect(await offline.resolve('local')).toEqual({ ...resolved, cloudTimeoutMs: 45_000 })
  expect(offline.session).not.toHaveBeenCalled()
})

it('makes no platform lookup for local-only mode or missing profiles and skips non-production sites', async () => {
  const local = mount()
  expect(await local.resolve('local')).toEqual(packaged)
  expect(local.session).not.toHaveBeenCalled()
  const anonymous = mount(90_000, origin, false)
  expect(await anonymous.resolve('auto')).toEqual(packaged)
  expect(anonymous.session).not.toHaveBeenCalled()
  for (const site of ['http://qingclaw.com', 'https://other.test', origin + '.other.test']) {
    const fixture = mount(90_000, site)
    expect(await fixture.resolve('cloud')).toEqual(packaged)
    expect(fixture.session).toHaveBeenCalledTimes(1)
  }
  expect(fetch).not.toHaveBeenCalled()
})

it('uses the packaged revision offline after upgrade, schema changes or cache corruption', async () => {
  for (const value of [
    { ...tuned, revision: 1 }, { ...tuned, revision: 0 }, { ...tuned, schema: 2 },
    { ...tuned, enabled: false }, { ...tuned, max_render_edge: 1599 }, { ...tuned, cloud_timeout_ms: 180_001 },
    { ...tuned, script: 'ignore' }, { ...tuned, endpoint: 'https://other.test' },
  ]) {
    await seed(value)
    expect(await mount().resolve('local')).toEqual(packaged)
  }
  for (const raw of ['{', ' '.repeat(4097)]) {
    await writeFile(path, raw)
    expect(await mount().resolve('local')).toEqual(packaged)
  }
  expect(fetch).not.toHaveBeenCalled()
})

it('preserves V3 after years offline, clock rollback and a restart with no network access', async () => {
  for (const age of [7 * 24 * hour, 365 * 5 * 24 * hour, -hour]) {
    await seed(tuned, age)
    const offline = mount()
    expect(await offline.resolve('local')).toEqual(resolved)
    await offline.ctx.fiber.dispose()
    expect(await mount().resolve('local')).toEqual(resolved)
    expect(offline.session).not.toHaveBeenCalled()
  }
  expect(fetch).not.toHaveBeenCalled()
})

it('checks again when a clock moves backwards, preserving V3 until V4 is installed', async () => {
  await seed(tuned, -hour)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...tuned, revision: 4 })))
  const host = mount()
  expect(await host.resolve('local')).toEqual(resolved)
  expect(fetch).not.toHaveBeenCalled()
  expect(await host.resolve('auto')).toEqual(resolved)
  await vi.waitFor(async () => { expect((await host.resolve('local')).revision).toBe(4) })
  expect((await mount().resolve('local')).revision).toBe(4)
  expect(fetch).toHaveBeenCalledOnce()
})

it('uses a same-revision or newer installation over cached settings and templates', () => {
  const saved = { checkedAt: 100, policy: { ...tuned, schema: 1 as const, enabled: true as const, amount_patterns: ['###.###.###.##'] } }
  expect(selectOcrPolicy(packaged, saved, 90_000)).toEqual({ ...resolved, amountPatterns: ['###.###.###.##'] })
  for (const revision of [3, 4]) {
    const installed = { ...packaged, revision, maxRenderEdge: 3400 }
    expect(selectOcrPolicy(installed, saved, 90_000)).toEqual(installed)
  }
})

it('downloads only literal amount review templates and reuses them on the next offline launch', async () => {
  const masks = ['###.###.###.##', '##.##%#', '##,###,##%', '#'.repeat(28) + '.#.#']
  const update = { ...tuned, amount_patterns: masks }
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(update)))
  const fixture = mount()
  expect(await fixture.resolve('auto')).toEqual(packaged)
  await vi.waitFor(async () => { expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ policy: update }) })
  expect(await fixture.resolve('local')).toEqual({ ...resolved, amountPatterns: masks })
  const offline = mount()
  expect(await offline.resolve('local')).toEqual({ ...resolved, amountPatterns: masks })
  expect(offline.session).not.toHaveBeenCalled()
  expect(fetch).toHaveBeenCalledOnce()
})

it('rejects unsafe templates, ordinary amounts and out-of-bounds groups as a whole', async () => {
  const invalid = ['###', '##.##', '##.##%', '#,###,###', '#.###.###%', '##,##,###', '#,###.##', '#.###,##',
    '#.#%##%', '##..##', '12.345.67', '##.##.##\n', '#.a.#', 'https://example.test', '.*', '#'.repeat(29) + '.#.#']
  const masks = Array.from({ length: 13 }, (_, index) => '#'.repeat(index + 1) + '.#.#')
  for (const templates of [null, '##.##%#', [], [1], ['##.##%#', '##.##%#'], masks, ...invalid.map(mask => ['##.##%#', mask])]) {
    await seed({ ...tuned, amount_patterns: templates })
    expect(await mount().resolve('local'), JSON.stringify(templates)).toEqual(packaged)
  }
  await seed({ ...tuned, amount_patterns: masks.slice(0, 12) })
  expect((await mount().resolve('local')).amountPatterns).toHaveLength(12)
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps the last good settings on invalid responses, stale revisions and failures', async () => {
  await seed(tuned, 365 * 24 * hour)
  for (const reply of [
    Response.json({ ...tuned, revision: 2 }), Response.json({ ...tuned, max_render_edge: 3000 }),
    Response.json({ ...tuned, revision: 4, schema: 2 }), Response.json({ ...tuned, revision: 4, script: 'ignore' }),
    Response.json({ ...tuned, revision: 4, cloud_timeout_ms: 29999 }),
    Response.json({ ...tuned, revision: 4, max_render_edge: 4001 }),
    Response.json({ ...tuned, revision: 4 }, { status: 503 }),
    new Response(' '.repeat(4096) + JSON.stringify({ ...tuned, revision: 4 }), { headers: { 'content-type': 'application/json' } }),
    new Response('{', { headers: { 'content-type': 'application/json' } }), undefined,
  ]) {
    const consumed = Promise.withResolvers<boolean>()
    vi.stubGlobal('fetch', vi.fn(async () => {
      consumed.resolve(true)
      if (!reply) throw new Error('offline')
      return reply
    }))
    const fixture = mount()
    expect(await fixture.resolve('auto')).toEqual(resolved)
    await consumed.promise
    if (reply) await vi.waitFor(() => { expect(reply.bodyUsed).toBe(true) })
    expect(await fixture.resolve('local')).toEqual(resolved)
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ policy: tuned })
  }
})

it('honors an explicit higher reset and a later revision restoring old parameters', async () => {
  const reset = { revision: 4, schema: 1, enabled: false }
  await seed(tuned, 7 * hour)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(reset)))
  const first = mount()
  expect(await first.resolve('auto')).toEqual(resolved)
  await vi.waitFor(async () => { expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ policy: reset }) })
  expect(await first.resolve('local')).toEqual(packaged)
  await seed(reset, 7 * hour)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...tuned, revision: 5 })))
  const next = mount()
  expect(await next.resolve('cloud')).toEqual(packaged)
  await vi.waitFor(async () => { expect((await next.resolve('local')).revision).toBe(5) })
})

it('aborts a stalled policy refresh on disposal', async () => {
  const request = vi.fn<typeof fetch>(() => new Promise(() => {}))
  vi.stubGlobal('fetch', request)
  const { ctx, resolve } = mount()
  expect(await resolve('auto')).toEqual(packaged)
  await vi.waitFor(() => { expect(request).toHaveBeenCalledOnce() })
  await ctx.fiber.dispose()
  expect(request.mock.calls[0]![1]?.signal?.aborted).toBe(true)
})
