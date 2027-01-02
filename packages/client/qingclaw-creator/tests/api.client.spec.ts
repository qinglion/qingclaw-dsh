// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { getMyPackages, submitListing } from '../src/client/api.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

function respond(packages: unknown[], publications: unknown[]) {
  vi.stubGlobal('fetch', vi.fn(async (url: URL) => {
    const action = new URL(url).searchParams.get('action')
    return new Response(JSON.stringify(action === 'packages' ? { packages } : { publications }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
  }))
}

it('titles a package by its listed application, then its newest one, then its package name', async () => {
  respond([
    { package_name: '@qinglion/desk', description: '', latest_version: '2.0.0', versions: [] },
    { package_name: '@qinglion/blender', description: '', latest_version: '3.1.0', versions: [] },
    { package_name: '@qinglion/plain', description: '', latest_version: '1.0.0', versions: [] },
  ], [
    { id: 1, package_name: '@qinglion/desk', version: '1.0.0', title: '自媒体工作台', state: 'published', current: true },
    { id: 5, package_name: '@qinglion/desk', version: '2.0.0', title: '自媒体工作台 2', state: 'pending' },
    { id: 2, package_name: '@qinglion/blender', version: '3.0.0', title: 'Blender 助手', state: 'delisted' },
    { id: 7, package_name: '@qinglion/blender', version: '3.1.0', title: 'Blender 助手新版', state: 'pending' },
    { id: 8, package_name: '@qinglion/plain', version: '1.0.0', title: '   ', state: 'pending' },
  ])
  const rows = await getMyPackages(new AbortController().signal)
  expect(rows.map(row => row.title)).toEqual(['自媒体工作台', 'Blender 助手新版', '@qinglion/plain'])
})

it('preserves the desktop fetch receiver and falls back when a shell has no HTTP hook', async () => {
  const local = { status: 204, async fetch() { return new Response(null, { status: this.status }) } }
  const fallback = vi.fn(async () => new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fallback)
  vi.stubGlobal('__DSH_TRANSPORT__', local)
  const submit = () => submitListing('@qinglion/desk', '1.0.0', new AbortController().signal)
  await expect(submit()).resolves.toBeUndefined()
  expect(fallback).not.toHaveBeenCalled()
  vi.stubGlobal('__DSH_TRANSPORT__', {})
  await expect(submit()).resolves.toBeUndefined()
  expect(fallback).toHaveBeenCalledOnce()
})

it('preserves textual listing refusals and falls back to HTTP status for structured errors', async () => {
  const send = vi.fn()
    .mockResolvedValueOnce(Response.json({ message: 'denied', error: 'fallback' }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ message: {}, error: 'conflict' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ error: {} }, { status: 503 }))
  vi.stubGlobal('fetch', send)
  const submit = () => submitListing('@qinglion/desk', '1.0.0', new AbortController().signal)
  await expect(submit()).rejects.toMatchObject({ message: 'denied', cause: 403 })
  await expect(submit()).rejects.toMatchObject({ message: 'conflict', cause: 409 })
  await expect(submit()).rejects.toMatchObject({ message: 'HTTP 503', cause: 503 })
})

it('includes shared packages and separates both active versions without returning tester details', async () => {
  const package_name = '@qinglion/desk'
  respond([{ package_name, owner_id: 3, collaborator_ids: [4], versions: [
    { version: '1.1.0' }, { version: '1.0.0', listing_blocked_by_version: true },
  ] }], ['selected', 'all'].map((audience, i) => ({
    package_name, id: i + 1, title: 'Desk', version: i ? '1.0.0' : '1.1.0', state: 'published',
    current: true, audience, version_audience: true, testers: [{ id: 8 }],
  })))
  const [pkg] = await getMyPackages(new AbortController().signal)
  expect(pkg?.versions).toEqual([
    { version: '1.1.0', market_state: 'published', audience: 'selected', listing_blocked_by_version: false, review_note: null },
    { version: '1.0.0', market_state: 'published', audience: 'all', listing_blocked_by_version: false, review_note: null },
  ])
})
