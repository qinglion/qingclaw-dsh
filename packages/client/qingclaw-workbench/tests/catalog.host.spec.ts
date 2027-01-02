import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { expectPrivateFile, privateFixtureDirectory } from '../../../../scripts/test-private-file.ts'
import { parseWorkbenchCatalog, WorkbenchDirectory } from '../src/catalog.ts'
import { isReservedWorkbenchPackage } from '../src/market-source.ts'

const url = new URL('https://beta.qingclaw.com/workbenches/index.json')
const entry = { packageName: '@qinglion/dsh-media-desk', version: '2.7.2', panelId: 'media-desk',
  title: '自媒体工作台', description: '创作', category: '工具', author: 'QingClaw', registry: 'https://npm.qingclaw.com/' }
const parse = (row: object) => parseWorkbenchCatalog({ schemaVersion: 1, workbenches: [row] }, url)

it('reserves the official package name and leaves renamed personal workbenches independent', () => {
  expect(isReservedWorkbenchPackage('@qinglion/dsh-smart-review')).toBe(true)
  expect(isReservedWorkbenchPackage('@qinglion/qingclaw-llm-wiki')).toBe(true)
  expect(isReservedWorkbenchPackage('@qinglion/dsh-online-video-courses')).toBe(true)
  expect(isReservedWorkbenchPackage('@qinglion/dsh-smart-review-personal')).toBe(false)
  expect(isReservedWorkbenchPackage('@local/dsh-smart-review')).toBe(false)
  expect(isReservedWorkbenchPackage('@local/dsh-lawyer-workbench')).toBe(false)
})

it('accepts scoped, pinned workbench packages and resolves only same-origin previews', () => {
  expect(parse({ ...entry, previewUrl: '/workbenches/desk.webp' })[0]?.previewUrl).toBe('https://beta.qingclaw.com/workbenches/desk.webp')
  expect(parse({ ...entry, previewUrl: 'https://example.com/file.webp' })[0]?.previewUrl).toBeUndefined()
  for (const extra of [{ version: 'latest' }, { packageName: 'dsh-media-desk' },
    { registry: 'https://registry.npmjs.org/' }, { panelId: 'plugins' }]) {
    expect(() => parse({ ...entry, ...extra })).toThrow()
  }
  expect(() => parseWorkbenchCatalog({ schemaVersion: 1, workbenches: [entry, entry] }, url)).toThrow()
})

it('lists a published plugin that opens from an entry point of its own, without a panel id', () => {
  const listed = { packageName: '@qinglion/dsh-clip', version: '1.0.0', title: '底栏工具', description: '只在底栏出现',
    category: '工具', author: 'QingClaw', registry: 'https://npm.qingclaw.com/' }
  expect(parse(listed)[0]).not.toHaveProperty('panelId')
  // A declared panel id keeps every check the catalog makes of an openable panel.
  for (const panelId of ['../settings', 'plugins', 'QingClaw']) {
    expect(() => parse({ ...listed, panelId })).toThrow()
  }
})

it('resolves the manifest logo and every declared preview from the catalog origin', () => {
  const row = parse({ ...entry, iconUrl: '/workbenches/desk-logo.webp',
    previews: ['/workbenches/one.webp', 'https://example.com/off-origin.webp', 7] })[0]
  expect(row?.iconUrl).toBe('https://beta.qingclaw.com/workbenches/desk-logo.webp')
  expect(row?.previews).toEqual(['https://beta.qingclaw.com/workbenches/one.webp'])
  expect(parse({ ...entry, iconUrl: 'https://example.com/logo.webp', previews: 'one.webp' })[0])
    .not.toHaveProperty('iconUrl')
  expect(parse({ ...entry, previews: [7] })[0]).not.toHaveProperty('previews')
})

it('keeps scalable artwork the catalog serves, so an icon may be an SVG', () => {
  const row = parse({ ...entry, iconUrl: '/workbenches/desk-logo.svg',
    previewUrl: '/workbenches/desk.svg', previews: ['/workbenches/one.svg', '/workbenches/two.webp'] })[0]
  expect(row?.iconUrl).toBe('https://beta.qingclaw.com/workbenches/desk-logo.svg')
  expect(row?.previewUrl).toBe('https://beta.qingclaw.com/workbenches/desk.svg')
  expect(row?.previews).toEqual([
    'https://beta.qingclaw.com/workbenches/one.svg',
    'https://beta.qingclaw.com/workbenches/two.webp',
  ])
})

it('keeps the related-resource cards the catalog resolved', () => {
  const row = parse({ ...entry, links: [
    { url: 'https://weixin.qq.com/sph/AHfxwU7MP7', title: '视频号', image: 'https://cdn.example.com/cover.webp' },
    { url: 'http://insecure.example.com', title: 'insecure' },
    { url: 'https://ok.example.com', title: '  ' },
  ] })[0]
  expect(row?.links).toEqual([
    { url: 'https://weixin.qq.com/sph/AHfxwU7MP7', title: '视频号', image: 'https://cdn.example.com/cover.webp' },
  ])
})

it('accepts only the registry this deployment configures, with or without its trailing slash', () => {
  const local = { ...entry, registry: 'http://127.0.0.1:4873/' }
  expect(parseWorkbenchCatalog({ schemaVersion: 1, workbenches: [local] }, url, 'http://127.0.0.1:4873/')[0]?.registry)
    .toBe('http://127.0.0.1:4873/')
  expect(parseWorkbenchCatalog({ schemaVersion: 1, workbenches: [local] }, url, 'http://127.0.0.1:4873')[0]?.packageName)
    .toBe('@qinglion/dsh-media-desk')
  expect(() => parseWorkbenchCatalog({ schemaVersion: 1, workbenches: [local] }, url)).toThrow()
  expect(() => parseWorkbenchCatalog({ schemaVersion: 1, workbenches: [entry] }, url, 'http://127.0.0.1:4873/')).toThrow()
})

it('reopens verified catalog entries after an offline restart, rejects another source or a corrupted cache', async () => {
  const dir = await privateFixtureDirectory('qingclaw-directory-')
  const options = { cacheFile: join(dir, 'feed.json'), cacheTtlMs: 0, maxResponseBytes: 64_000, fetchTimeoutMs: 2000 }
  const create = (source = url) => new WorkbenchDirectory(source, options, new AbortController().signal)
  const fetch = vi.fn(async () => new Response(JSON.stringify({ schemaVersion: 1, workbenches: [entry] })))
  vi.stubGlobal('fetch', fetch)
  try {
    expect(await create().get(false)).toEqual({ entries: [entry], stale: false })
    const file = join(dir, 'workbench-catalog-v1.json')
    await expectPrivateFile(file)
    fetch.mockRejectedValue(new Error('offline'))
    expect(await create().get(false)).toEqual({ entries: [entry], stale: true })
    await expect(create(new URL('https://qingclaw.com/workbenches/index.json')).get(false)).rejects.toThrow('offline')
    const data = JSON.parse(await readFile(file, 'utf8')) as { workbenches: [typeof entry] }
    data.workbenches[0].registry = 'https://registry.npmjs.org/'
    await writeFile(file, JSON.stringify(data))
    await expect(create().get(false)).rejects.toThrow('offline')
  } finally {
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  }
})

it('refreshes a recent legacy catalog after upgrading the client and preserves the range for offline restarts', async () => {
  const dir = await privateFixtureDirectory('qingclaw-compat-directory-')
  const options = { cacheFile: join(dir, 'feed.json'), cacheTtlMs: 300_000, maxResponseBytes: 64_000, fetchTimeoutMs: 2000 }
  const create = () => new WorkbenchDirectory(url, options, new AbortController().signal)
  const release = { ...entry, engines: { dsh: '>=0.2.3-alpha.4' } }
  const file = join(dir, 'workbench-catalog-v1.json')
  const fetch = vi.fn(async () => Response.json({ schemaVersion: 1, workbenches: [release] }))
  vi.stubGlobal('fetch', fetch)
  try {
    await writeFile(file, JSON.stringify({ source: url.href, fetchedAt: Date.now(), schemaVersion: 1, workbenches: [entry] }))
    expect(await create().get(false)).toEqual({ entries: [release], stale: false })
    expect(fetch).toHaveBeenCalledOnce()
    fetch.mockRejectedValue(new Error('offline'))
    expect(await create().get(true)).toEqual({ entries: [release], stale: true })
  } finally {
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  }
})

it('isolates signed-in catalogs and caches only public releases for offline use', async () => {
  const source = new URL('https://qingclaw.com/workbenches/index.json')
  const dir = await privateFixtureDirectory('qingclaw-public-catalog-')
  const options = { cacheFile: join(dir, 'feed.json'), cacheTtlMs: 300_000, maxResponseBytes: 64_000, fetchTimeoutMs: 2000 }
  const create = () => new WorkbenchDirectory(source, options, new AbortController().signal)
  const session = { origin: source.origin, token: 'invited-token', requestHeaders: { 'x-route': 'account' } }
  const publicEntry = { ...entry, engines: { dsh: '*' } }
  const preview = { ...publicEntry, packageName: '@qinglion/private', panelId: 'private', preview: true,
    iconUrl: '/icons/private.svg?ticket=invitation' }
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const invited = new Headers(init?.headers).get('X-DSH-Auth-Token') === session.token
    return Response.json({ schemaVersion: 1, workbenches: invited ? [publicEntry, preview] : [publicEntry] })
  })
  vi.stubGlobal('fetch', fetch)
  try {
    const directory = create()
    const first = await directory.get(false, session)
    expect(first.entries[1]?.iconUrl).toBe('https://qingclaw.com/icons/private.svg?ticket=invitation')
    expect(await directory.get(false, session)).toEqual(first)
    expect(fetch).toHaveBeenCalledExactlyOnceWith(source, expect.objectContaining({
      credentials: 'omit', redirect: 'error', headers: { Accept: 'application/json', 'x-route': 'account', 'X-DSH-Auth-Token': session.token },
    }))
    const file = await readFile(join(dir, 'workbench-catalog-v1.json'), 'utf8')
    expect(JSON.parse(file)).toMatchObject({ workbenches: [publicEntry] })
    expect(file).not.toMatch(/invited-token|private|ticket=/)
    fetch.mockRejectedValueOnce(new Error('offline'))
    expect(await create().get(false, session)).toEqual({ entries: [publicEntry], stale: true })
    expect(await directory.get(false, { ...session, token: 'other' })).toEqual({ entries: [publicEntry], stale: false })
    expect((await directory.get(false, session)).entries).toHaveLength(2)
    expect((await directory.get(false, null)).entries).toEqual([publicEntry])
    expect((await directory.get(true, { ...session, origin: 'https://example.com' })).entries).toEqual([publicEntry])
    expect(fetch).toHaveBeenLastCalledWith(source, expect.objectContaining({ headers: { Accept: 'application/json' } }))
  } finally {
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  }
})

it('keeps a late preview response out of the next account’s catalog', async () => {
  const source = new URL('https://qingclaw.com/workbenches/index.json')
  const options = { cacheTtlMs: 300_000, maxResponseBytes: 64_000, fetchTimeoutMs: 2000 }
  const directory = new WorkbenchDirectory(source, options, new AbortController().signal)
  const viewer = { origin: source.origin, token: 'invited' }
  const gate = Promise.withResolvers<Response>()
  const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValueOnce(gate.promise)
    .mockResolvedValueOnce(Response.json({ schemaVersion: 1, workbenches: [] }))
  vi.stubGlobal('fetch', fetch)
  try {
    const first = directory.get(false, viewer)
    await vi.waitFor(() => { expect(fetch).toHaveBeenCalledOnce() })
    const next = { ...viewer, token: 'other' }
    expect((await directory.get(false, next)).entries).toEqual([])
    gate.resolve(Response.json({ schemaVersion: 1, workbenches: [{ ...entry, preview: true, engines: { dsh: '*' } }] }))
    await expect(first).rejects.toThrow('account changed')
    expect((await directory.get(false, next)).entries).toEqual([])
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally { vi.unstubAllGlobals() }
})

it('resolves a private update and a public version of the same package separately', async () => {
  const source = new URL('https://qingclaw.com/workbenches/index.json')
  const dir = await privateFixtureDirectory('qingclaw-version-directory-')
  const options = { cacheFile: join(dir, 'feed.json'), cacheTtlMs: 300_000, maxResponseBytes: 64_000, fetchTimeoutMs: 2000 }
  const directory = new WorkbenchDirectory(source, options, new AbortController().signal)
  const session = { origin: source.origin, token: 'invited' }
  const current = { ...entry, engines: { dsh: '*' } }
  const preview = { ...current, version: '2.7.3', preview: true, iconUrl: '/art.svg?ticket=invite' }
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const invited = new Headers(init?.headers).get('X-DSH-Auth-Token') === session.token
    return Response.json({ schemaVersion: 1, workbenches: [invited ? preview : current] })
  })
  vi.stubGlobal('fetch', fetch)
  try {
    expect((await directory.get(false)).entries).toEqual([current])
    expect((await directory.get(false, session)).entries).toMatchObject([{ version: '2.7.3', preview: true }])
    const file = await readFile(join(dir, 'workbench-catalog-v1.json'), 'utf8')
    expect(file).not.toMatch(/2\.7\.3|ticket=|invite/)
    expect((await directory.get(false, { ...session, token: 'ordinary' })).entries).toEqual([current])
    expect((await directory.get(false)).entries).toEqual([current])
    expect(fetch).toHaveBeenCalledTimes(4)
  } finally { vi.unstubAllGlobals(); await rm(dir, { recursive: true, force: true }) }
})
