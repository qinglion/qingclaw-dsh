import { afterEach, expect, it, vi } from 'vitest'
import { withPublishedWorkbenchRanges } from '../src/catalog-range-fallback.ts'

const url = new URL('https://qingclaw.com/workbenches/index.json')
const entry = { packageName: '@qinglion/dsh-example', version: '1.1.0', registry: 'https://npm.qingclaw.com/',
  title: 'Example', category: 'Tools', author: 'QingClaw', description: '' }
const range = '>=0.2.3-alpha.4 <0.3.0'
const engines = { dsh: range }
const current = { version: entry.version, publishTimestamp: 123, source: { type: 'npm', registry: entry.registry }, engines }
const plugins = (versions: object[], name = entry.packageName) => ({ format: 1, title: 'Market', plugins: [{ name, versions }] })
const load = (controller = new AbortController()) => withPublishedWorkbenchRanges([entry], url, 5000, 10000, controller.signal)

afterEach(() => vi.unstubAllGlobals())

it('joins the public range to the exact npm release using the configured site without credentials', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json(plugins([{ ...current, version: '2.0.0', engines: { dsh: '*' } }, current])))
  vi.stubGlobal('fetch', fetch)
  expect(await load()).toEqual([{ ...entry, engines }])
  expect(fetch).toHaveBeenCalledWith(new URL('/auth-api/v0/dsh/plugin-market/index.json', url), expect.objectContaining({
    credentials: 'omit', redirect: 'error', headers: { Accept: 'application/json' },
  }))
})

it('recognizes a directory that already supplies requirements without a second request', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const entries = [{ ...entry, engines }]
  expect(await withPublishedWorkbenchRanges(entries, url, 5000, 10000, new AbortController().signal)).toBe(entries)
  expect(fetch).not.toHaveBeenCalled()
})

it('preserves the listing when the supplemental source, package, version, declaration, or response cannot be used', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  for (const data of [
    plugins([{ ...current, source: { type: 'npm', registry: 'https://registry.example/' } }]),
    plugins([{ ...current, source: { type: 'npm' } }]), plugins([{ ...current, version: '1.0.0' }]),
    plugins([current], '@qinglion/dsh-other'), plugins([{ ...current, engines: {} }]), {},
  ]) {
    fetch.mockResolvedValueOnce(Response.json(data))
    expect(await load()).toEqual([entry])
  }
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 })).mockRejectedValueOnce(new Error('offline'))
  expect(await load()).toEqual([entry])
  expect(await load()).toEqual([entry])
})

it('propagates shutdown during the optional read', async () => {
  const controller = new AbortController()
  vi.stubGlobal('fetch', () => { controller.abort(new Error('shutdown')); throw controller.signal.reason })
  await expect(load(controller)).rejects.toThrow('shutdown')
})
