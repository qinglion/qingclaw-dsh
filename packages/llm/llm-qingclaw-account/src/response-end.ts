/** Observe standalone gateway terminal events without retaining response content. */
import { Buffer } from 'node:buffer'

const prefix = 'data: '
const done = Buffer.from(prefix + '[DONE]\n\n')
const interrupted = Buffer.from(prefix + '{"error":{"code":"incomplete_stream"}}\n\n')

type ReaderBoundary = 'terminal-cr' | 'trailing-bytes'

/**
 * Check for a terminal marker before deciding whether to repeat a request.
 * @param timing - request-scoped facts retained on an assistant attempt.
 * @returns whether an unusable reply may have reached settlement, including an unconfirmed SDK stop.
 */
export function hasTerminalEvidence(timing: Readonly<Record<string, number | string>> | undefined): boolean {
  return timing?.decodedSseEnd === 'done'
    || timing?.sdkTerminalBoundary === 'terminal-cr' || timing?.sdkTerminalBoundary === 'trailing-bytes'
}

/** Match the gateway's canonical frames across arbitrary byte and CRLF splits. */
export class ResponseEnd {
  private matched = 0
  private marker = done
  private cr = false
  private sawDone = false
  private boundary?: ReaderBoundary
  private emptyLine = true
  private failure?: 'gateway' | 'transport' | 'eof'

  /**
   * Feed chunks in wire order so a terminal frame can span multiple chunks.
   * @param bytes - response bytes from the SDK reader or the request-scoped Undici observer.
   */
  accept(bytes: Uint8Array): void {
    for (const byte of bytes) {
      if (this.cr && byte !== 10) this.matched = -1
      this.cr = byte === 13
      if (this.cr) continue
      if (this.matched === prefix.length) this.marker = byte === interrupted[prefix.length] ? interrupted : done
      if (this.matched >= 0 && byte === this.marker[this.matched]) this.matched++
      else this.matched = byte === 10 && this.emptyLine ? 0 : -1
      this.emptyLine = byte === 10
      if (this.matched === this.marker.length) {
        if (this.marker === interrupted) this.failure = 'gateway'
        else this.sawDone = true
      }
    }
  }

  /** True only when the final bytes terminate the gateway's canonical DONE frame. */
  get complete(): boolean {
    return !this.failure && !this.cr && this.marker === done && this.matched === done.length
  }

  /** A non-aborted SDK reader stopped at an ambiguous boundary. This does not confirm a complete receipt. */
  get readerBoundary(): ReaderBoundary | undefined { return this.boundary }

  /** Explicit gateway failure or an observed incomplete read on the official route. */
  get interruption(): string | undefined { return this.failure }

  /**
   * Inspect the decoded gateway stream in the SDK's read path. EOF and read failure
   * are authoritative here even when Undici diagnostic events are unavailable.
   * @param body - unconsumed, successful SSE body from the official chat endpoint.
   * @param signal - SDK request signal, aborted before stream cleanup on premature exit.
   * @returns a single backpressured stream with the original bytes and cancellation.
   */
  monitor(body: ReadableStream<Uint8Array>, signal?: AbortSignal | null): ReadableStream<Uint8Array> {
    const reader = body.getReader()
    let cancelled = false
    return new ReadableStream({
      pull: async (controller) => {
        let next
        try {
          next = await reader.read()
        } catch (error) {
          if (!cancelled) this.failure ??= 'transport'
          reader.releaseLock()
          throw error
        }
        if (cancelled) return
        if (next.done) {
          if (!this.complete) this.failure ??= 'eof'
          reader.releaseLock()
          controller.close()
          return
        }
        this.accept(next.value)
        controller.enqueue(next.value)
      },
      cancel: async (reason) => {
        cancelled = true
        // The SDK treats CR as a line ending and can stop before consuming the final LF.
        // Never drain after cancellation or promote these observations to complete.
        if (reason === undefined && signal?.aborted === false && !this.failure && !this.complete) {
          if (this.sawDone) this.boundary = 'trailing-bytes'
          else if (this.cr && this.marker === done && this.matched === done.length - 1) this.boundary = 'terminal-cr'
        }
        try { await reader.cancel(reason) } finally { reader.releaseLock() }
      },
    }, { highWaterMark: 0 })
  }
}
