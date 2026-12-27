import { HarnessError } from '@deepseek-ai/dsh-error'
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { isMobileResourceId } from './mobile-chat-adapter.ts'
import { RemoteWebAccess, type RemoteWebOptions } from './remote-web-access.ts'
import { MobileHost } from './mobile-host.ts'

// Each part fits the relay's JSON envelope. A multiple of three keeps base64 padding on the last part.
const SINGLE_FRAME_BYTES = 1024 * 1024
const CHUNK_BYTES = 192 * 1024
const MAX_CHUNKS = 64
const MAX_BUFFERED_BYTES = 36 * 1024 * 1024
const MAX_QUEUED_FRAMES = 2048
const WRITE_TIMEOUT_MS = 30_000
const WEB_TARGET = /^web-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu

type Frame = Record<string, unknown>
interface Write {
  payload: string
  deadline: number
}

function fields(value: unknown): value is Frame {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
export interface RemoteRoom {
  id: string
  desktopToken: string
  pairingSecret: string
  pairingExpiresAt: number
  expiresAt: number
}

export function parseRoom(value: unknown): RemoteRoom {
  if (!fields(value)) throw new HarnessError('Invalid room', 'MOBILE_INVALID_ROOM')
  const { id, desktop_token, pairing_secret, pairing_expires_at, expires_at } = value
  const safeToken = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]{16,512}$/.test(s)
  if (
    typeof id !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
    !safeToken(desktop_token) ||
    !safeToken(pairing_secret) ||
    typeof pairing_expires_at !== 'string' ||
    typeof expires_at !== 'string'
  )
    throw new HarnessError('Invalid room', 'MOBILE_INVALID_ROOM')
  const pairingExpiresAt = Date.parse(pairing_expires_at),
    expiresAt = Date.parse(expires_at)
  if (!(pairingExpiresAt > Date.now() && expiresAt >= pairingExpiresAt)) throw new HarnessError('Invalid room expiration', 'MOBILE_INVALID_ROOM')
  return { id, desktopToken: desktop_token, pairingSecret: pairing_secret, pairingExpiresAt, expiresAt }
}

interface RelayOptions extends RemoteWebOptions {
  platformOrigin: string
  onRevoked(): void
  /** The Platform moved the room's expiry forward while this desktop stayed in use. */
  onExtended?(expiresAt: number): void
}

/** Chat is the default. The Web carrier requires a separate account grant and local approval. */
export class MobileRelay {
  private socket?: WebSocket | undefined
  private retry?: ReturnType<typeof setTimeout> | undefined
  private heartbeat?: ReturnType<typeof setTimeout> | undefined
  private backoff = 500
  private stopped = false
  private host?: MobileHost | undefined
  private stream?: { sessionId: string; abort: AbortController } | undefined
  private readonly inFlight = new Set<string>()
  private readonly recentResults = new Map<string, Frame>()
  private readonly web: RemoteWebAccess
  private readonly identifier: string
  private readonly writes: Write[] = []
  private queuedBytes = 0
  private writeTimeout: ReturnType<typeof setTimeout> | undefined
  private phoneGeneration = 0
  ready = false
  private decision: 'approved' | 'denied' | undefined
  get paired(): boolean { return this.decision === 'approved' }
  get denied(): boolean { return this.decision === 'denied' }
  confirmDecision(requestId: string, decision: 'approved' | 'denied'): void {
    if (!this.decision && this.pendingRequestId === requestId) {
      this.pendingRequestId = undefined
      this.decision = decision
    }
  }
  pendingRequestId: string | undefined
  phoneOnline = false
  constructor(
    private readonly options: RelayOptions,
    readonly room: RemoteRoom,
  ) {
    this.web = new RemoteWebAccess(options, (id, value) => {
      const sessionId = 'web-' + id
      this.send({ type: 'event', sessionId, value }, sessionId)
    })
    this.identifier = JSON.stringify({ channel: 'MobileRelayChannel', room_id: room.id })
  }
  open(): void {
    if (this.stopped || this.socket) return
    if (this.room.expiresAt <= Date.now()) {
      this.options.onRevoked()
      return
    }
    const target = new URL('/mobile/cable', this.options.platformOrigin)
    target.protocol = 'wss:'
    const socket = new WebSocket(target, 'actioncable-v1-json', {
      origin: this.options.platformOrigin,
      headers: { authorization: 'Bearer ' + this.room.desktopToken },
      handshakeTimeout: 10_000,
      maxPayload: 256 * 1024,
      perMessageDeflate: false,
    })
    this.socket = socket
    const watch = () => {
      clearTimeout(this.heartbeat)
      this.heartbeat = setTimeout(() => {
        socket.terminate()
      }, 25_000)
    }
    socket.on('open', watch)
    socket.on('message', (bytes) => {
      if (this.socket !== socket || this.stopped) return
      let envelope: unknown
      try {
        const text = typeof bytes === 'string' ? bytes : Buffer.isBuffer(bytes) ? bytes.toString('utf8') : undefined
        if (text === undefined) return
        envelope = JSON.parse(text)
      } catch {
        return
      }
      if (!fields(envelope)) return
      watch()
      if (envelope.type === 'welcome') {
        socket.send(JSON.stringify({ command: 'subscribe', identifier: this.identifier }))
      } else if (envelope.type === 'disconnect') {
        if (envelope.reconnect === false) this.options.onRevoked()
        else socket.close()
      } else if (envelope.identifier === this.identifier) {
        if (envelope.type === 'reject_subscription') {
          this.options.onRevoked()
          return
        }
        if (fields(envelope.message)) this.receive(envelope.message)
      }
    })
    socket.on('error', () => {
      /* close schedules bounded reconnect without leaking the token */
    })
    socket.on('close', () => {
      if (this.socket !== socket) return
      this.socket = undefined
      clearTimeout(this.heartbeat)
      this.ready = false
      this.phoneOnline = false
      this.pendingRequestId = undefined
      this.stopHost()
      if (this.stopped) return
      this.retry = setTimeout(() => {
        this.open()
      }, this.backoff)
      this.backoff = Math.min(8000, this.backoff * 2)
    })
  }
  stop(): void {
    this.stopped = true
    clearTimeout(this.retry)
    clearTimeout(this.heartbeat)
    this.stopHost()
    this.socket?.terminate()
    this.socket = undefined
    this.ready = false
    this.decision = undefined
    this.phoneOnline = false
    this.recentResults.clear()
  }
  private stopHost(): void {
    this.resetWrites()
    this.stream?.abort.abort()
    this.stream = undefined
    this.host?.stop()
    this.host = undefined
  }
  private receive(message: Frame): void {
    if (message.type === 'revoked') {
      this.options.onRevoked()
      return
    }
    if (message.type === 'offline') {
      this.resetWrites()
      this.phoneOnline = false
      // The room survives a browser reload. A new request can open a fresh stream.
      this.stream?.abort.abort()
      this.stream = undefined
      return
    }
    if (message.type === 'pair_requested') {
      if (this.ready && !this.decision && isMobileResourceId(message.request_id)) this.pendingRequestId = message.request_id
      return
    }
    if (message.type === 'state') {
      this.ready = true
      this.backoff = 500
      // A room follows this desktop's use, so its stored credential and local
      // expiry must follow the Platform instead of aging out.
      if (typeof message.expires_at === 'string') {
        const expiresAt = Date.parse(message.expires_at)
        if (Number.isFinite(expiresAt)) this.options.onExtended?.(expiresAt)
      }
      // Each room has a single, irreversible approval decision. Late pub/sub
      // notifications must not expose the consumed invitation again.
      if (!this.decision) {
        if (message.status === 'denied') this.decision = 'denied'
        else if (message.status === 'approved' && message.paired === true) this.decision = 'approved'
      }
      this.pendingRequestId = !this.decision && isMobileResourceId(message.request_id) ? message.request_id : undefined
      const online = this.paired && message.online === true
      const lease = online && message.webPreview === true && typeof message.webLease === 'string'
        && /^[0-9a-f]{64}$/u.test(message.webLease) ? message.webLease : undefined
      if ((this.phoneOnline && !online) || (this.web.currentLease !== undefined && this.web.currentLease !== lease)) {
        this.resetWrites()
        this.stream?.abort.abort()
        this.stream = undefined
      }
      this.phoneOnline = online
      this.web.setLease(lease)
      if (this.paired) this.host ??= new MobileHost(this.options)
      else this.stopHost()
      return
    }
    if (
      !this.ready ||
      !this.paired ||
      !this.host ||
      message.type !== 'request' ||
      !isMobileResourceId(message.id) ||
      typeof message.method !== 'string' ||
      !fields(message.payload)
    )
      return
    const { id, method, payload } = message
    const chunkRequestId = message.chunked === true ? id : undefined
    const generation = this.phoneGeneration
    const web = method.startsWith('web.')
    if (web && (!WEB_TARGET.test(id) || !this.web.currentLease || message.webLease !== this.web.currentLease)) return
    const previous = web ? undefined : this.recentResults.get(id)
    if (previous) {
      this.send(previous, chunkRequestId)
      return
    }
    if (this.inFlight.has(id)) return
    if (this.inFlight.size >= 32) {
      this.send({ type: 'result', id, ok: false, error: 'Mobile connection is busy.' })
      return
    }
    this.inFlight.add(id)
    const host = this.host
    void this.dispatch(host, method, payload, chunkRequestId)
      .catch(() => ({ ok: false, error: 'Mobile request failed.' }))
      .then((result) => {
        const frame = { type: 'result', id, ...result }
        this.inFlight.delete(id)
        if (this.stopped || !this.paired) return
        // Keep a bounded deduplication window. Large histories are intentionally not cached.
        if (!web && JSON.stringify(frame).length <= 16_384) {
          if (this.recentResults.size >= 100) {
            const oldest = this.recentResults.keys().next().value
            if (oldest !== undefined) this.recentResults.delete(oldest)
          }
          this.recentResults.set(id, frame)
        }
        if (this.host === host && generation === this.phoneGeneration) this.send(frame, chunkRequestId)
      })
  }
  private async dispatch(host: MobileHost, method: string, payload: Frame, chunkRequestId?: string): Promise<Frame> {
    if (method.startsWith('web.') && chunkRequestId) return this.web.request(method, payload)
    if (method !== 'stream.open' && method !== 'stream.close') return host.request(method, payload)
    const { sessionId } = payload
    if (!isMobileResourceId(sessionId) || Object.keys(payload).length !== 1) return { ok: false, error: 'Invalid session.' }
    if (method === 'stream.close') {
      if (this.stream?.sessionId === sessionId) {
        this.stream.abort.abort()
        this.stream = undefined
      }
      return { ok: true }
    }
    this.stream?.abort.abort()
    const abort = new AbortController()
    this.stream = { sessionId, abort }
    void host
      .stream(sessionId, abort.signal, (value) => {
        if (!abort.signal.aborted) this.send({ type: 'event', sessionId, value }, chunkRequestId)
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.stream?.abort === abort) this.stream = undefined
      })
    return { ok: true }
  }
  private envelope(frame: Frame): string {
    // Only the relay sees the lease. It checks each part before routing it to the current phone.
    const target = frame.requestId ?? frame.sessionId ?? frame.id
    const bound = typeof target === 'string' && WEB_TARGET.test(target)
      ? { ...frame, webLease: this.web.currentLease } : frame
    return JSON.stringify({
      command: 'message',
      identifier: this.identifier,
      data: JSON.stringify({ action: 'relay', frame: bound }),
    })
  }

  /** A phone opts in per request. Stream parts refer to the opening request, including after its result. */
  private send(frame: Frame, chunkRequestId?: string): void {
    const socket = this.socket
    if (!this.ready || socket?.readyState !== WebSocket.OPEN) return
    const raw = JSON.stringify(frame)
    const size = Buffer.byteLength(raw)
    const payload = size <= SINGLE_FRAME_BYTES ? this.envelope(frame) : undefined
    const deadline = Date.now() + WRITE_TIMEOUT_MS
    if (payload && Buffer.byteLength(payload) <= SINGLE_FRAME_BYTES) {
      this.enqueue(socket, payload, deadline)
      return
    }
    if (chunkRequestId !== undefined) {
      const count = Math.ceil(size / CHUNK_BYTES)
      if (count <= MAX_CHUNKS) {
        const bytes = Buffer.from(raw)
        const id = randomUUID()
        for (let index = 0; index < count; index++) {
          const data = bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES).toString('base64')
          if (!this.enqueue(socket, this.envelope({
            type: 'chunk', id, requestId: chunkRequestId, kind: frame.type, index, count, data,
          }), deadline)) break
        }
        return
      }
      if (frame.type === 'event') {
        this.send({ type: 'event', sessionId: frame.sessionId, value: { type: 'relay-overflow' } })
        return
      }
    }
    if (frame.type === 'result') {
      this.send({ type: 'result', id: frame.id, ok: false, error: 'Mobile response is too large.' })
    }
  }

  private resetWrites(): void {
    this.web.setLease()
    this.phoneGeneration++
    clearTimeout(this.writeTimeout)
    this.writes.length = 0
    this.queuedBytes = 0
  }

  /** Serialize writes behind the socket's flush callback so a slow uplink cannot accumulate unbounded parts. */
  private enqueue(socket: WebSocket, payload: string, deadline: number): boolean {
    const size = Buffer.byteLength(payload)
    if (this.writes.length >= MAX_QUEUED_FRAMES || this.queuedBytes + size > MAX_BUFFERED_BYTES) {
      this.resetWrites()
      socket.terminate()
      return false
    }
    this.queuedBytes += size
    this.writes.push({ payload, deadline })
    if (this.writes.length === 1) this.flush(socket)
    return true
  }

  private flush(socket: WebSocket): void {
    const write = this.writes[0]
    if (!write || this.socket !== socket || socket.readyState !== WebSocket.OPEN) return
    const fail = (): void => {
      if (this.writes[0] !== write) return
      this.resetWrites()
      socket.terminate()
    }
    const remaining = write.deadline - Date.now()
    if (remaining <= 0) {
      fail()
      return
    }
    this.writeTimeout = setTimeout(fail, remaining)
    socket.send(write.payload, (error) => {
      if (this.writes[0] !== write) return
      if (error) {
        fail()
        return
      }
      clearTimeout(this.writeTimeout)
      this.queuedBytes -= Buffer.byteLength(write.payload)
      this.writes.shift()
      this.flush(socket)
    })
  }
}
