/** Versioned, seekable audio and video responses for the document player. */
import type { WorkspaceFiles, WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { WorkspaceLocation } from '@deepseek-ai/dsh-api-workspace-files/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { mediaType } from './media.ts'

const baseHeaders = {
  'Cache-Control': 'private, no-store',
  'Content-Security-Policy': "sandbox; default-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
}

interface Interval {
  readonly start: number
  readonly end: number
}

/** Interpret one closed, open-ended or suffix range. Both endpoints are inclusive. */
function byteRange(value: string, size: number): Interval | undefined {
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(value)
  if (!match || size === 0) return undefined
  const first = Number(match[1])
  const last = Number(match[2])
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return undefined
  if (match[1] === '') return last > 0 ? { start: Math.max(0, size - last), end: size - 1 } : undefined
  const end = match[2] === '' ? size - 1 : Math.min(size - 1, last)
  return first <= end ? { start: first, end } : undefined
}

type MediaFiles = Pick<WorkspaceFiles, 'scopeOf' | 'stat' | 'readBytes'>

/** Each pull borrows one configured byte window and never retains earlier windows. */
function mediaStream(
  files: MediaFiles, scope: WorkspaceFileScope, location: WorkspaceLocation, version: string,
  range: Interval, signal: AbortSignal,
): ReadableStream<Uint8Array> {
  let offset = range.start
  const cancelled = new AbortController()
  const active = AbortSignal.any([signal, cancelled.signal])
  return new ReadableStream({
    async pull(controller) {
      active.throwIfAborted()
      const chunk = await files.readBytes(scope, location, { range: { offset } }, active)
      active.throwIfAborted()
      if (chunk.version !== version || chunk.data.byteLength === 0) {
        controller.error(new DOMException('Media file changed during playback', 'NotReadableError'))
        return
      }
      const data = chunk.data.subarray(0, range.end - offset + 1)
      offset += data.byteLength
      controller.enqueue(data)
      if (offset > range.end) controller.close()
    },
    cancel() { cancelled.abort() },
  }, { highWaterMark: 0 })
}

/**
 * Serve the requested file version and honor a single byte range for playback and seeking.
 *
 * @param files - Session-scoped workspace reader with the Host's file and byte-window checks.
 * @param request - Authenticated GET or HEAD from the player.
 * @param lifetime - Aborted when the route is removed.
 * @returns A bounded stream, metadata only for HEAD, or a failure without file contents.
 */
export async function serveMedia(files: MediaFiles, request: Request, lifetime: AbortSignal): Promise<Response> {
  const params = new URL(request.url).searchParams
  const sessionId = params.get('sessionId')
  const path = params.get('path')
  const version = params.get('v')
  const fail = (status: number) => new Response(null, { status, headers: baseHeaders })
  if (!sessionId || !path || !version || path.includes('\0')) return fail(400)
  const hostId = params.get('hostId')
  if (hostId !== null && (!hostId || hostId.includes('\0'))) return fail(400)
  const location: WorkspaceLocation = hostId === null ? { path } : { path, hostId }
  const type = mediaType(path)
  if (!type) return fail(415)
  const signal = AbortSignal.any([request.signal, lifetime])
  try {
    signal.throwIfAborted()
    const scope = await files.scopeOf(sessionId as SessionId, signal)
    if (!scope) return fail(404)
    const file = await files.stat(scope, location, signal)
    if (file.version !== version) return fail(409)
    const size = file.bytes
    if (size === undefined || !Number.isSafeInteger(size) || size < 0) return fail(422)
    const headers = new Headers(baseHeaders)
    headers.set('Content-Type', type)
    headers.set('Accept-Ranges', 'bytes')
    const value = request.method === 'HEAD' ? null : request.headers.get('range')
    const range = value === null ? { start: 0, end: size - 1 } : byteRange(value, size)
    if (!range) {
      headers.set('Content-Range', `bytes */${size}`)
      return new Response(null, { status: 416, headers })
    }
    headers.set('Content-Length', String(range.end - range.start + 1))
    if (value !== null) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
    const body = request.method === 'HEAD' || size === 0 ? null : mediaStream(files, scope, location, version, range, signal)
    return new Response(body, { status: value === null ? 200 : 206, headers })
  } catch (error) {
    if (signal.aborted) return fail(499)
    if (error instanceof Error && 'code' in error) {
      switch (error.code) {
        case 'workspace-file/not-found': case 'FS_NOT_FOUND': return fail(404)
        case 'workspace-file/not-regular-file': case 'FS_PERMISSION_DENIED': case 'FS_SANDBOX_DENIED': return fail(403)
      }
    }
    throw error
  }
}
