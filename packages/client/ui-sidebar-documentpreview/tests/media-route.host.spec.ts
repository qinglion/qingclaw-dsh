/** Exercise playback and seeking with a four-byte workspace window. */
import { Context } from '@deepseek-ai/cordis'
import { ConnectionAuthentication, HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import type { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import { expect, it, vi } from 'vitest'
import * as host from '../src/index.ts'
import { serveMedia } from '../src/media-route.ts'

const clip = 'sessionId=s1&path=clip.mp4&v=v1'

function fixture(bytes = 10) {
  const file = { absolutePath: '/work/clip.mp4', version: 'v1', bytes }
  const readBytes = vi.fn<WorkspaceFiles['readBytes']>(async (_scope, _path, { range }) => {
    if (!range) throw new Error('Unexpected complete-file read')
    const { offset = 0, length = 4 } = range
    const data = Uint8Array.from({ length: Math.min(length, 4, bytes - offset) }, (_, i) => 48 + (offset + i) % 10)
    return { ...file, offset, data, eof: offset + data.length === bytes }
  })
  const files: Pick<WorkspaceFiles, 'scopeOf' | 'stat' | 'readBytes'> = {
    scopeOf: async sessionId => sessionId === 's1' ? { sessionId, roots: [{ host: { kind: 'local' }, rootDir: '/work' }, { host: { kind: 'exec-host', id: 'build' }, rootDir: '/work' }] } : undefined,
    stat: async (_scope, { path }) => ({ ...file, absolutePath: '/work/' + path }),
    readBytes,
  }
  const request = (init?: RequestInit, query = clip) => serveMedia(
    files, new Request('http://localhost/api/workspace-media?' + query, init), new AbortController().signal,
  )
  return { request, readBytes, file, files }
}

it('uses the addressed host for metadata and every playback window', async () => {
  const { request, readBytes, files } = fixture()
  const stat = vi.spyOn(files, 'stat')
  const response = await request({}, 'sessionId=s1&path=/work/clip.mp4&hostId=build&v=v1')
  expect(await response.text()).toBe('0123456789')
  const location = { path: '/work/clip.mp4', hostId: 'build' }
  expect(stat.mock.calls[0]![1]).toEqual(location)
  expect(readBytes.mock.calls.map(call => call[1])).toEqual([location, location, location])
  expect((await request({}, clip + '&hostId=')).status).toBe(400)
  expect(stat).toHaveBeenCalledOnce()
})

it('serves the full video through successive workspace windows', async () => {
  const { request, readBytes } = fixture()
  const response = await request()
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toBe('video/mp4')
  expect(response.headers.get('accept-ranges')).toBe('bytes')
  expect(response.headers.get('cache-control')).toBe('private, no-store')
  expect(response.headers.get('content-length')).toBe('10')
  expect(await response.text()).toBe('0123456789')
  expect(readBytes.mock.calls.map(call => call[2].range?.offset)).toEqual([0, 4, 8])
})

it('reports audio metadata without reading bytes for HEAD', async () => {
  const { request, readBytes } = fixture()
  const response = await request({ method: 'HEAD' }, 'sessionId=s1&path=voice.wav&v=v1')
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toBe('audio/wav')
  expect(response.headers.get('content-length')).toBe('10')
  expect(response.body).toBeNull()
  expect(readBytes).not.toHaveBeenCalled()
})

it.each([
  ['bytes=2-6', '2-6', '23456'],
  ['bytes=8-', '8-9', '89'],
  ['bytes=-3', '7-9', '789'],
  ['bytes=9-20', '9-9', '9'],
])('returns the requested bytes for %s', async (range, interval, body) => {
  const { request } = fixture()
  const response = await request({ headers: { range } })
  expect(response.status).toBe(206)
  expect(response.headers.get('content-range')).toBe('bytes ' + interval + '/10')
  expect(response.headers.get('content-length')).toBe(String(body.length))
  expect(await response.text()).toBe(body)
})

it.each(['bytes=10-', 'bytes=8-7', 'bytes=-0', 'bytes=0-1,3-4', 'bytes=x-y'])('rejects %s before reading', async (range) => {
  const { request, readBytes } = fixture()
  const response = await request({ headers: { range } })
  expect(response.status).toBe(416)
  expect(response.headers.get('content-range')).toBe('bytes */10')
  expect(readBytes).not.toHaveBeenCalled()
})

it.each([
  ['sessionId=s1&path=clip.mp4', 400],
  ['sessionId=s1&path=page.html&v=v1', 415],
  ['sessionId=missing&path=clip.mp4&v=v1', 404],
  ['sessionId=s1&path=clip.mp4&v=old', 409],
] as const)('rejects %s without exposing content', async (query, status) => {
  const { request, readBytes } = fixture()
  const response = await request(undefined, query)
  expect(response.status).toBe(status)
  expect(response.body).toBeNull()
  expect(readBytes).not.toHaveBeenCalled()
})

it('reads large files on demand and propagates player cancellation', async () => {
  const { request, readBytes } = fixture(64 * 1024 * 1024)
  const response = await request()
  const reader = response.body!.getReader()
  expect(readBytes).not.toHaveBeenCalled()
  expect((await reader.read()).value?.length).toBe(4)
  expect(readBytes).toHaveBeenCalledTimes(1)
  const signal = readBytes.mock.calls[0]![3]
  expect(signal.aborted).toBe(false)
  await reader.cancel()
  expect(signal.aborted).toBe(true)
  expect(readBytes).toHaveBeenCalledTimes(1)
})

it('stops playback instead of joining bytes from different file versions', async () => {
  const { request, file } = fixture()
  const reader = (await request()).body!.getReader()
  await reader.read()
  file.version = 'v2'
  await expect(reader.read()).rejects.toMatchObject({ name: 'NotReadableError' })
})

it('seeks beyond four GiB without reading the prefix or wrapping an offset', async () => {
  const start = 2 ** 32 + 1
  const { request, readBytes } = fixture(start + 4)
  const response = await request({ headers: { range: `bytes=${start}-` } })
  expect(response.status).toBe(206)
  expect(response.headers.get('content-range')).toBe(`bytes ${start}-${start + 3}/${start + 4}`)
  expect(await response.text()).toBe('7890')
  expect(readBytes).toHaveBeenCalledOnce()
  expect(readBytes.mock.calls[0]![2].range?.offset).toBe(start)
})

it('unregisters the media route and stops outstanding reads when the preview plugin unloads', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin((owner) => { new ConnectionAuthentication(owner); new HostConnectionService(owner, []) })
    const connection = ctx.get('connection') as HostConnectionService
    const { files, readBytes } = fixture()
    ctx.provide('workspaceFiles', files as WorkspaceFiles)
    const handler = connection.createSharedFetchHandler('/api')
    const fetchClip = () => handler.fetch(new Request('http://localhost/api/workspace-media?' + clip), connection.browserPeer)
    const plugin = ctx.plugin(host, {})
    await plugin.await()
    const reader = (await fetchClip()).body!.getReader()
    await reader.read()
    await plugin.dispose()
    expect((await fetchClip()).status).toBe(404)
    await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' })
    expect(readBytes).toHaveBeenCalledOnce()
  } finally { await ctx.fiber.dispose() }
})
