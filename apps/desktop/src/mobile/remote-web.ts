/** Local transport for one explicitly approved, owner-level Web client. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { parseRemoteStreamClientMessage, REMOTE_STREAM_MUX_PATH } from '@deepseek-ai/dsh-api-gateway/stream-protocol'
import WebSocket from 'ws'
import { isMobileResourceId } from './mobile-chat-adapter.ts'
import type { MobileHostOptions } from './mobile-host.ts'

type Frame = Record<string, unknown>
const compress = promisify(gzip)
const MIB = 1024 * 1024
const UPLOAD_PATH = '/api/session/uploadFileBinary'
const CHUNK_BYTES = 48 * 1024
const MAX_UPLOAD_BYTES = 50 * MIB
const MAX_RESPONSE_BYTES = 32 * MIB
// Leave headroom for base64 and the result envelope inside the relay's 12 MiB budget.
const MAX_ENCODED_BYTES = 8 * MIB
const MAX_SOCKET_BYTES = 11 * MIB
const MAX_REQUEST_BYTES = MIB
const REQUEST_TIMEOUT = 60_000
const UPLOAD_IDLE_TIMEOUT = 90_000

interface Upload {
  url: URL
  parts: Uint8Array<ArrayBuffer>[]
  bytes: number
  controller: AbortController
  timer: NodeJS.Timeout
  sealing: boolean
}

/** Only errors created at this boundary can be returned to the phone. */
class WebFailure extends HarnessError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'MOBILE_WEB_FAILED', options)
  }
}

function check(condition: unknown, message = 'Invalid remote Web request.'): asserts condition {
  if (!condition) throw new WebFailure(message)
}

function fields(payload: Frame, ...names: string[]): void {
  check(Object.keys(payload).every(key => key === 'op' || names.includes(key)))
}

function host(options: MobileHostOptions) {
  const origin = options.harnessUrl()
  const cookie = options.harnessCookie()
  check(origin && /^https?:\/\/(?:127\.0\.0\.1|\[::1\]):[0-9]{1,5}\/?$/u.test(origin)
    && cookie && /^dsh-desktop-session=[A-Za-z0-9_-]{43}$/u.test(cookie), 'Desktop Host unavailable.')
  return { origin, cookie, secret: cookie.slice(cookie.indexOf('=') + 1) }
}

function target(origin: string, path: unknown): URL {
  check(typeof path === 'string' && path.length <= 8192 && /^\/[!-~]*$/u.test(path)
    && !path.startsWith('//') && !/[\\#]/u.test(path))
  const url = new URL(path, origin)
  // Reject URL parser normalization, encoded delimiters and traversal before selecting a route.
  check(url.origin === new URL(origin).origin && url.pathname + url.search === path
    && !url.pathname.includes('%') && !url.pathname.includes('//'))
  return url
}

function rpcBody(url: URL, data: unknown): string {
  check(!url.search && /^\/api\/(?:[a-zA-Z0-9_$.-]+\/)+[a-zA-Z0-9_$.-]+$/u.test(url.pathname)
    && url.pathname !== UPLOAD_PATH && typeof data === 'string' && Buffer.byteLength(data) <= MAX_REQUEST_BYTES)
  const method = url.pathname.slice('/api/'.length)
  // A Web client cannot issue another owner's browser credential or approve a device.
  check(!method.startsWith('remoteConnection/') || method === 'remoteConnection/status'
    || method === 'remoteConnection/pairingRequests')
  const body: unknown = JSON.parse(data)
  check(body && typeof body === 'object' && 'type' in body && body.type === 'client-request'
    && 'rpcId' in body && typeof body.rpcId === 'string' && body.rpcId.length > 0
    && 'method' in body && body.method === method && 'payload' in body)
  return data
}

function validateUpload(url: URL): void {
  const query = url.searchParams
  check(url.pathname === UPLOAD_PATH && isMobileResourceId(query.get('sessionId')))
  for (const [key, value] of query) {
    check(['sessionId', 'name', 'mediaType'].includes(key) && query.getAll(key).length === 1
      && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value))
    if (key === 'name') check(!/[\\/]/u.test(value) && value !== '.' && value !== '..')
    if (key === 'mediaType') check(/^image\/[a-zA-Z0-9+.-]+$/u.test(value))
  }
}

/** Bind the local Desktop credential to one owner approval for its entire lifetime. */
export class RemoteWebPlugin {
  private readonly binding
  private readonly lifetime = new AbortController()
  private readonly uploads = new Map<string, Upload>()
  private socket: WebSocket | undefined
  private buffered = 0

  /**
   * @param options - private Desktop Host accessors supplied by the pairing bridge.
   * @param emit - ordered downlink for this approved phone only.
   */
  constructor(private readonly options: MobileHostOptions, private readonly emit: (value: Frame) => void) {
    this.binding = host(options)
  }

  /** Cancel all local I/O and discard uncommitted bytes on phone or Host replacement. */
  stop(): void {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    this.closeSocket()
    for (const id of this.uploads.keys()) this.discard(id)
  }

  private current(): boolean {
    if (this.lifetime.signal.aborted) return false
    if (this.options.harnessUrl() === this.binding.origin && this.options.harnessCookie() === this.binding.cookie) return true
    this.stop()
    return false
  }

  /**
   * @param payload - untrusted request, after the relay has verified owner approval and phone identity.
   * @returns transport data with no HTTP headers or local authentication material.
   */
  async request(payload: Frame): Promise<Frame> {
    try {
      check(this.current(), 'Desktop connection expired.')
      const value = await this.dispatch(payload)
      check(this.current(), 'Desktop connection expired.')
      return value
    } catch (error) {
      if (error instanceof WebFailure) throw error
      throw new WebFailure('Desktop Web request failed.', { cause: error })
    }
  }

  private async dispatch(payload: Frame): Promise<Frame> {
    switch (payload.op) {
      case 'get': {
        fields(payload, 'path')
        const url = target(this.binding.origin, payload.path)
        check((url.pathname === '/' && !url.search) || /^\/(?:plugins|assets)\//u.test(url.pathname))
        return this.read(url)
      }
      case 'post': {
        fields(payload, 'path', 'body')
        const url = target(this.binding.origin, payload.path)
        return this.read(url, rpcBody(url, payload.body))
      }
      case 'socket.open':
        fields(payload)
        await this.openSocket()
        return {}
      case 'socket.send': {
        fields(payload, 'data')
        const socket = this.socket
        check(socket && socket.readyState === WebSocket.OPEN, 'Desktop stream is closed.')
        check(typeof payload.data === 'string' && Buffer.byteLength(payload.data) <= MAX_REQUEST_BYTES
          && socket.bufferedAmount <= MAX_REQUEST_BYTES)
        parseRemoteStreamClientMessage(payload.data)
        socket.send(payload.data)
        return {}
      }
      case 'socket.close':
        fields(payload)
        this.closeSocket()
        return {}
      case 'upload.open': {
        fields(payload, 'path')
        const url = target(this.binding.origin, payload.path)
        validateUpload(url)
        check(this.uploads.size < 2, 'Too many active uploads.')
        const uploadId = randomUUID()
        const timer = setTimeout(() => { this.discard(uploadId) }, UPLOAD_IDLE_TIMEOUT).unref()
        this.uploads.set(uploadId, { url, timer, controller: new AbortController(), parts: [], bytes: 0, sealing: false })
        return { uploadId }
      }
      case 'upload.abort':
        fields(payload, 'uploadId')
        check(typeof payload.uploadId === 'string')
        this.discard(payload.uploadId)
        return {}
      case 'upload.chunk':
      case 'upload.complete':
        return this.upload(payload)
      default:
        throw new WebFailure('Unsupported remote Web request.')
    }
  }

  private async upload(payload: Frame): Promise<Frame> {
    const id = payload.uploadId
    check(typeof id === 'string')
    const upload = this.uploads.get(id)
    check(upload && !upload.sealing, 'Upload unavailable.')
    if (payload.op === 'upload.chunk') {
      fields(payload, 'uploadId', 'data', 'offset')
      const data = payload.data
      check(payload.offset === upload.bytes && typeof data === 'string' && data.length > 0
        && data.length <= CHUNK_BYTES / 3 * 4 && upload.parts.length < 2048)
      const bytes = Buffer.from(data, 'base64')
      check(bytes.toString('base64') === data && bytes.length + upload.bytes <= MAX_UPLOAD_BYTES)
      upload.parts.push(bytes)
      upload.bytes += bytes.length
      upload.timer.refresh()
      return {}
    }
    fields(payload, 'uploadId')
    upload.sealing = true
    clearTimeout(upload.timer)
    try {
      const blob = new Blob(upload.parts, { type: 'application/octet-stream' })
      upload.parts.length = 0
      return await this.read(upload.url, blob, upload.controller.signal)
    } finally {
      this.discard(id)
    }
  }

  private discard(id: string): void {
    const upload = this.uploads.get(id)
    if (!upload) return
    this.uploads.delete(id)
    clearTimeout(upload.timer)
    upload.controller.abort()
    upload.parts.length = 0
  }

  private async read(url: URL, body?: string | Blob, abort?: AbortSignal): Promise<Frame> {
    const signals = [this.lifetime.signal, AbortSignal.timeout(REQUEST_TIMEOUT)]
    if (abort) signals.push(abort)
    const signal = AbortSignal.any(signals)
    const headers = new Headers({ cookie: this.binding.cookie })
    if (typeof body === 'string') headers.set('content-type', 'application/json')
    const response = await fetch(url, {
      headers, signal, redirect: 'error', ...(body === undefined ? {} : { method: 'POST', body }),
    })
    const parts: Uint8Array[] = []
    let size = 0
    try {
      if (response.body) {
        for await (const part of response.body) {
          check(size + part.byteLength <= MAX_RESPONSE_BYTES && this.buffered + part.byteLength <= 2 * MAX_RESPONSE_BYTES,
            'Desktop response exceeds the Web transfer limit.')
          parts.push(part)
          size += part.byteLength
          this.buffered += part.byteLength
        }
      }
      const data = Buffer.concat(parts, size)
      const contentType = response.headers.get('content-type') ?? 'application/octet-stream'
      check(!data.includes(this.binding.secret) && !contentType.includes(this.binding.secret))
      const compressed = size >= 1024 ? await compress(data) : data
      const encoded = compressed.length < size ? compressed : data
      check(encoded.length <= MAX_ENCODED_BYTES, 'Desktop response exceeds the Web transfer limit.')
      signal.throwIfAborted()
      return {
        status: response.status, contentType, data: encoded.toString('base64'),
        encoding: encoded === data ? 'identity' : 'gzip',
      }
    } finally {
      this.buffered -= size
    }
  }

  private closeSocket(): void {
    const socket = this.socket
    this.socket = undefined
    socket?.terminate()
  }

  private async openSocket(): Promise<void> {
    check(!this.socket, 'Desktop stream already open.')
    const url = new URL(REMOTE_STREAM_MUX_PATH, this.binding.origin)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(url, {
      headers: { cookie: this.binding.cookie }, handshakeTimeout: 10_000, maxPayload: MAX_SOCKET_BYTES,
      followRedirects: false, perMessageDeflate: false,
    })
    this.socket = socket
    await new Promise<void>((resolve, reject) => {
      let opened = false
      socket.once('open', () => {
        if (socket !== this.socket || !this.current()) {
          socket.terminate()
          return
        }
        opened = true
        resolve()
      })
      socket.on('message', (raw, binary) => {
        if (socket !== this.socket || !this.current()) return
        const data = Buffer.isBuffer(raw) ? raw.toString('utf8') : undefined
        if (binary || !data || data.includes(this.binding.secret)
          || Buffer.byteLength(JSON.stringify(data)) > MAX_SOCKET_BYTES) {
          socket.terminate()
          return
        }
        try {
          this.emit({ event: 'socket.message', data })
        } catch {
          socket.terminate()
        }
      })
      socket.on('error', () => { socket.terminate() })
      socket.once('close', () => {
        if (!opened) reject(new WebFailure('Desktop stream failed to open.'))
        if (socket !== this.socket) return
        this.socket = undefined
        if (opened && this.current()) {
          try {
            this.emit({ event: 'socket.close' })
          } catch {
            this.stop()
          }
        }
      })
    })
  }
}
