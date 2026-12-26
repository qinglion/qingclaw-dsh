/** Attempt-local milestones for QingClaw chat requests. Never retain message bodies or raw headers. */
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { DEFAULT_BASE_URL } from './config.ts'
import { ResponseEnd } from './response-end.ts'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function nonblank(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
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
  private readonly fields: Record<string, number | string> = { startedAt: Date.now(), deliveryOperationId: randomUUID() }
  private terminal = new ResponseEnd()
  private uncompressedSse = false
  private officialChat = false
  private choiceState?: 'open' | 'finished' | 'late-tool'
  private unsuccessfulFinish = false
  private toolState?: 'present' | 'invalid'
  private unsubscribe?: () => void

  /**
   * Record only the first observation of each milestone.
   * @param phase - elapsed time field for this event.
   */
  mark(phase: 'credentialReadyMs' | 'subagentAdmittedMs' | 'historyReadyMs' | 'payloadReadyMs' | 'fetchStartMs' | 'responseHeadersMs'
    | 'sendHeadersMs' | 'bodySentMs' | 'firstBodyChunkMs' | 'responseBodyEndMs' | 'firstBlockMs' | 'firstTextMs' | 'totalMs'): void {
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
   * Measure transport phases and monitor the official gateway's terminal event.
   * @param input - target supplied by the account adapter.
   * @param init - fetch options with an optional serialized request body.
   * @param decodedBytes - UTF-8 length before gzip, omitted for an ordinary upload.
   * @returns the response consumed by the SDK.
   */
  async fetch(input: RequestInfo | URL, init: RequestInit, decodedBytes?: number): Promise<Response> {
    if (this.fields.gzipSourceBytes !== undefined) {
      // A rejected compressed request has no order. Track the replacement upload separately.
      this.close()
      for (const field of ['deliveryOperationId', 'sendHeadersMs', 'bodySentMs', 'requestBytes', 'gzipSourceBytes']) {
        const value = this.fields[field]
        if (value !== undefined) this.fields['rejected' + field.charAt(0).toUpperCase() + field.slice(1)] = value
      }
      this.fields.deliveryOperationId = randomUUID()
      delete this.fields.gzipSourceBytes
      delete this.fields.fetchStartMs
      delete this.fields.sendHeadersMs
      delete this.fields.bodySentMs
      delete this.fields.responseHeadersMs
      delete this.fields.firstBodyChunkMs
      delete this.fields.httpStatus
      delete this.fields.requestId
      delete this.fields.acsRequestId
      delete this.fields.gatewayCostMs
      delete this.fields.upstreamServiceMs
      this.fields.uploadFallback = 'identity'
    }
    if (decodedBytes !== undefined && init.body instanceof Uint8Array) {
      this.fields.gzipSourceBytes = decodedBytes
      this.fields.requestBytes = init.body.byteLength
    }
    if (typeof init.body === 'string') this.fields.requestBytes = Buffer.byteLength(init.body)
    this.mark('fetchStartMs')
    this.terminal = new ResponseEnd()
    delete this.choiceState
    this.unsuccessfulFinish = false
    delete this.toolState
    this.uncompressedSse = false
    delete this.fields.responseBodyEndMs
    delete this.fields.gatewayAdmissionWaitMs
    delete this.fields.gatewayQuotaWaitMs
    const url = input instanceof Request ? input.url : String(input)
    const method = init.method ?? (input instanceof Request ? input.method : 'GET')
    this.officialChat = url === DEFAULT_BASE_URL + '/chat/completions' && method.toUpperCase() === 'POST'
    if (this.officialChat) {
      const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
      headers.set('X-QC-Upload-Attempt', String(this.fields.deliveryOperationId))
      init = { ...init, headers }
    }
    let response: Response
    try {
      response = await this.dispatch(input, init)
    } catch (error) {
      this.close()
      throw error
    }
    this.mark('responseHeadersMs')
    this.fields.httpStatus = response.status
    for (const [name, key] of [['x-qc-admission-wait-ms', 'gatewayAdmissionWaitMs'], ['x-qc-quota-wait-ms', 'gatewayQuotaWaitMs']] as const) {
      const raw = response.headers.get(name)
      if (raw && /^(?:0|[1-9]\d{0,4})$/u.test(raw) && Number(raw) <= 60_000) this.fields[key] = Number(raw)
    }
    const sse = response.ok && response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'text/event-stream'
    if (response.ok) {
      this.uncompressedSse = sse && (response.headers.get('content-encoding') ?? 'identity').toLowerCase() === 'identity'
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
    if (this.officialChat && sse && response.body) {
      this.choiceState = 'open'
      const signal = init.signal ?? (input instanceof Request ? input.signal : undefined)
      return new Response(this.terminal.monitor(response.body, signal), response)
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
    const ended = channel('undici:request:trailers')
    let request: unknown
    const capture = (event: unknown) => { request ??= requestOf(event) }
    const onSending = (event: unknown) => { if (request && requestOf(event) === request) this.mark('sendHeadersMs') }
    const onSent = (event: unknown) => { if (request && requestOf(event) === request) this.mark('bodySentMs') }
    const onHeaders = (event: unknown) => { if (request && requestOf(event) === request) this.mark('responseHeadersMs') }
    const onData = (event: unknown) => {
      if (request && requestOf(event) === request) {
        this.mark('firstBodyChunkMs')
        if (!this.officialChat && isObject(event) && event.chunk instanceof Uint8Array) this.terminal.accept(event.chunk)
      }
    }
    const onEnd = (event: unknown) => {
      if (request && requestOf(event) === request) {
        this.mark('responseBodyEndMs')
        this.close()
      }
    }
    this.close()
    this.unsubscribe = () => {
      sending.unsubscribe(onSending)
      sent.unsubscribe(onSent)
      headers.unsubscribe(onHeaders)
      received.unsubscribe(onData)
      ended.unsubscribe(onEnd)
    }
    sending.subscribe(onSending)
    sent.subscribe(onSent)
    headers.subscribe(onHeaders)
    received.subscribe(onData)
    ended.subscribe(onEnd)
    created.subscribe(capture)
    try {
      return fetch(input, init)
    } finally {
      created.unsubscribe(capture)
      if (!request) this.close()
    }
  }

  /**
   * Observe the same first choice pi-ai consumes. A terminal event may carry the final delta.
   * @param event - parsed provider event, before pi-ai assembles tool arguments.
   */
  observeChoice(event: unknown): void {
    if (!this.choiceState || this.choiceState === 'late-tool' || !isObject(event) || !Array.isArray(event.choices)) return
    const choice: unknown = event.choices[0]
    if (!isObject(choice)) return
    // The SDK keeps the last finish reason. A later stop cannot authorize tools after a
    // length limit, a filter or a provider error. Preserve the SDK's successful aliases.
    const reason = choice.finish_reason
    if (reason && reason !== 'stop' && reason !== 'end' && reason !== 'tool_calls' && reason !== 'function_call') {
      this.unsuccessfulFinish = true
    }
    if (this.choiceState === 'open') {
      if (reason) this.choiceState = 'finished'
      return
    }
    const calls = isObject(choice.delta) ? choice.delta.tool_calls : undefined
    if (!Array.isArray(calls) || !calls.length) return
    // An empty argument delta can be a harmless placeholder or create a new unnamed block.
    // Let pi-ai resolve IDs and sparse indexes, then check the actual blocks at finish.
    const empty = calls.every((call: unknown) =>
      isObject(call) && !call.id && !call.custom && !call.extra_content
      && isObject(call.function) && !call.function.name && call.function.arguments === '')
    if (!empty) this.choiceState = 'late-tool'
  }

  /** Reject the entire official tool batch when its completion or identities are inconsistent. */
  get toolBatchError(): string | undefined {
    if (this.choiceState === 'late-tool') return '模型在回复结束后又发送了工具片段，本次工具调用未执行。'
    if (this.toolState === 'invalid') return '模型返回的工具调用缺少标识或名称，本次工具调用未执行。'
    if (this.toolState && this.unsuccessfulFinish) return '模型返回的结束原因不一致，本次工具调用未执行。'
    return undefined
  }

  /** Only a fully observed terminal frame on the official route confirms a decoded receipt. */
  get confirmedDone(): boolean { return this.officialChat && this.terminal.complete }

  /** The gateway stream failed or the SDK exhausted it without a complete terminal event. */
  get interruption(): string | undefined { return this.officialChat ? this.terminal.interruption : undefined }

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
    if (this.choiceState && chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
      const { id, name } = chunk.block
      if (!nonblank(id) || !nonblank(name)) this.toolState = 'invalid'
      else this.toolState ??= 'present'
    }
    if (chunk.type !== 'finish') return chunk
    this.close()
    this.mark('totalMs')
    if (this.interruption) this.fields.streamInterruption = this.interruption
    // The decoded reader can see DONE even when raw HTTP diagnostics are unavailable.
    if (this.confirmedDone && chunk.reason.kind !== 'aborted') this.fields.decodedSseEnd = 'done'
    if (this.officialChat && chunk.reason.kind === 'error' && this.terminal.readerBoundary) {
      this.fields.sdkTerminalBoundary = this.terminal.readerBoundary
    }
    if (this.uncompressedSse && this.terminal.complete && this.fields.responseBodyEndMs !== undefined) {
      this.fields.sseEnd = 'done'
    }
    return { ...chunk, requestTiming: { ...this.fields } }
  }
}
