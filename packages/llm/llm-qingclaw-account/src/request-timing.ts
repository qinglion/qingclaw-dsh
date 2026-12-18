/** Attempt-local milestones for QingClaw chat requests. Never retain message bodies or raw headers. */
import { Buffer } from 'node:buffer'
import { channel } from 'node:diagnostics_channel'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function requestOf(event: unknown): unknown {
  return isObject(event) ? event.request : undefined
}

function tokenLimit(value: string | null): number | undefined {
  if (!value || !/^[1-9]\d{0,15}$/.test(value)) return
  const limit = Number(value)
  return Number.isSafeInteger(limit) ? limit : undefined
}

/** Offsets use one monotonic clock. Only startedAt is a Unix timestamp in milliseconds. */
export class AccountRequestTiming {
  private readonly start = performance.now()
  private readonly fields: Record<string, number | string> = { startedAt: Date.now() }
  private unsubscribe?: () => void

  /**
   * Record only the first observation of each milestone.
   * @param phase - elapsed time field for this event.
   */
  mark(phase: 'credentialReadyMs' | 'subagentAdmittedMs' | 'historyReadyMs' | 'payloadReadyMs' | 'fetchStartMs' | 'responseHeadersMs'
    | 'sendHeadersMs' | 'bodySentMs' | 'firstBodyChunkMs' | 'firstBlockMs' | 'firstTextMs' | 'totalMs'): void {
    this.fields[phase] ??= Math.round(performance.now() - this.start)
  }

  /**
   * Count image parts before serialization without reading their URLs.
   * @param body - outgoing chat payload after optional lossless image encoding.
   * @param images - count and UTF-8 bytes saved on the final data URLs, when any changed.
   */
  payload(body: unknown, images?: { pngConverted: number; pngBytesSaved: number }): void {
    this.mark('payloadReadyMs')
    if (images) {
      this.fields.pngConverted = images.pngConverted
      this.fields.pngBytesSaved = images.pngBytesSaved
    }
    if (!isObject(body) || !Array.isArray(body.messages)) return
    let imageCount = 0
    for (const message of body.messages) {
      if (!isObject(message) || !Array.isArray(message.content)) continue
      for (const part of message.content) {
        if (isObject(part) && part.type === 'image_url') imageCount++
      }
    }
    this.fields.imageCount = imageCount
  }

  /**
   * Measure transport phases without wrapping, cloning or draining the SSE response.
   * @param input - target supplied by the account adapter.
   * @param init - fetch options with an optional serialized request body.
   * @returns the original response for the SDK.
   */
  async fetch(input: RequestInfo | URL, init: RequestInit): Promise<Response> {
    if (typeof init.body === 'string') this.fields.requestBytes = Buffer.byteLength(init.body)
    this.mark('fetchStartMs')
    let response: Response
    try {
      response = await this.dispatch(input, init)
    } catch (error) {
      this.close()
      throw error
    }
    this.mark('responseHeadersMs')
    this.fields.httpStatus = response.status
    if (response.ok) {
      const requested = tokenLimit(response.headers.get('x-qc-requested-max-tokens'))
      const effective = tokenLimit(response.headers.get('x-qc-effective-max-tokens'))
      if (requested !== undefined && effective !== undefined && effective <= requested) {
        this.fields.requestedMaxTokens = requested
        this.fields.effectiveMaxTokens = effective
      }
    }
    const qcRequestId = response.headers.get('x-qc-request-id')
    if (qcRequestId && /^[a-zA-Z0-9_.:@-]{1,128}$/.test(qcRequestId)) this.fields.qcRequestId = qcRequestId
    for (const [header, key] of [['x-request-id', 'requestId'], ['x-acs-request-id', 'acsRequestId']] as const) {
      const value = response.headers.get(header)
      if (value && uuid.test(value)) this.fields[key] = value
    }
    for (const [header, key] of [['req-cost-time', 'gatewayCostMs'], ['x-envoy-upstream-service-time', 'upstreamServiceMs']] as const) {
      const value = response.headers.get(header)
      if (value && /^\d{1,9}$/.test(value)) this.fields[key] = Number(value)
    }
    return response
  }

  // Node creates the Undici request synchronously inside fetch. Limit discovery to
  // that stack frame, then correlate concurrent requests by object identity only.
  // Other transports simply omit these milestones.
  private dispatch(input: RequestInfo | URL, init: RequestInit): Promise<Response> {
    const created = channel('undici:request:create')
    const sending = channel('undici:client:sendHeaders')
    const sent = channel('undici:request:bodySent')
    const headers = channel('undici:request:headers')
    const received = channel('undici:request:bodyChunkReceived')
    let request: unknown
    const capture = (event: unknown) => { request ??= requestOf(event) }
    const onSending = (event: unknown) => { if (request && requestOf(event) === request) this.mark('sendHeadersMs') }
    const onSent = (event: unknown) => { if (request && requestOf(event) === request) this.mark('bodySentMs') }
    const onHeaders = (event: unknown) => { if (request && requestOf(event) === request) this.mark('responseHeadersMs') }
    const onData = (event: unknown) => {
      if (request && requestOf(event) === request) {
        this.mark('firstBodyChunkMs')
        this.close()
      }
    }
    this.close()
    this.unsubscribe = () => {
      sending.unsubscribe(onSending)
      sent.unsubscribe(onSent)
      headers.unsubscribe(onHeaders)
      received.unsubscribe(onData)
    }
    sending.subscribe(onSending)
    sent.subscribe(onSent)
    headers.subscribe(onHeaders)
    received.subscribe(onData)
    created.subscribe(capture)
    try {
      return fetch(input, init)
    } finally {
      created.unsubscribe(capture)
      if (!request) this.close()
    }
  }

  /** Release all transport observers on early return, abort and failure. */
  close(): void {
    this.unsubscribe?.()
    delete this.unsubscribe
  }

  /**
   * Track the first block and first nonempty text independently.
   * @param chunk - provider event in delivery order.
   * @returns the original event or a terminal chunk with a detached timing snapshot.
   */
  observe(chunk: StreamChunk): StreamChunk {
    if (chunk.type === 'block-start' && this.fields.firstBlockType === undefined) {
      this.mark('firstBlockMs')
      this.fields.firstBlockType = chunk.blockType
    }
    if (chunk.type === 'text-delta' && chunk.text) this.mark('firstTextMs')
    if (chunk.type !== 'finish') return chunk
    this.close()
    this.mark('totalMs')
    return { ...chunk, requestTiming: { ...this.fields } }
  }
}
