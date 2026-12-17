/** Preloaded only in the application's pnpm process. No request metadata crosses the IPC channel. */
import { subscribe } from 'node:diagnostics_channel'
import { isMainThread } from 'node:worker_threads'
import { basename } from 'node:path'

/** Undici exposes raw header pairs as buffers on HTTP/1 and strings on HTTP/2. */
function contentLength(headers: unknown): number | undefined {
  if (!Array.isArray(headers)) return undefined
  for (let index = 0; index < headers.length; index += 2) {
    if (String(headers[index]).toLowerCase() !== 'content-length') continue
    const size = Number(headers[index + 1])
    if (Number.isSafeInteger(size) && size > 0) return size
  }
  return undefined
}

function observeDownloads(): void {
  // pnpm's reporter omits intermediate bytes for small archives and chunked transfers.
  // Concurrent archives share one interval from the first response to the last trailer.
  const active = new Set<object>()
  let started = 0
  let published = 0
  let pending: NodeJS.Timeout | undefined
  let receivedBytes = 0
  let totalBytes: number | undefined
  let connected = true
  const send = (download: object | null): void => {
    if (!connected || !process.connected) return
    process.send?.({ download }, (error: Error | null) => { if (error) connected = false })
  }
  const publish = (): void => {
    pending = undefined
    if (published === receivedBytes) return
    published = receivedBytes
    const elapsed = performance.now() - started
    const bytesPerSecond = elapsed < 250 ? 0 : Math.round(receivedBytes * 1000 / elapsed)
    send({ receivedBytes, totalBytes, bytesPerSecond })
  }
  subscribe('undici:request:headers', (message) => {
    const { request, response } = message as {
      request: { method: string; path: string }
      response: { statusCode: number; headers: unknown }
    }
    if (request.method !== 'GET' || response.statusCode !== 200 || !/\.(?:tgz|tar\.gz)(?:\?|$)/iu.test(request.path)) return
    if (!active.size) {
      started = performance.now()
      published = 0
      receivedBytes = 0
      totalBytes = 0
    }
    active.add(request)
    const length = contentLength(response.headers)
    totalBytes = length === undefined || totalBytes === undefined ? undefined : totalBytes + length
  })
  subscribe('undici:request:bodyChunkReceived', (message) => {
    const { request, chunk } = message as { request: object; chunk: Uint8Array }
    if (!active.has(request) || !chunk.byteLength) return
    receivedBytes += chunk.byteLength
    if (!published) publish()
    else pending ??= setTimeout(publish, 250).unref()
  })
  const finish = (message: unknown): void => {
    const { request } = message as { request: object }
    if (!active.delete(request) || active.size) return
    clearTimeout(pending)
    publish()
    if (published) send(null)
  }
  subscribe('undici:request:trailers', finish)
  subscribe('undici:request:error', finish)
}

// --import also runs in workers and forked Node children. Only the package manager owns this channel.
if (isMainThread && process.send && basename(process.argv[1] ?? '') === 'pnpm.mjs') observeDownloads()
