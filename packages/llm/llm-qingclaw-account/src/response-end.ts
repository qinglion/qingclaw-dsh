import { Buffer } from 'node:buffer'

/** Detect the gateway's terminal SSE frame without decoding or retaining response bytes. */
const done = Buffer.from('data: [DONE]\n\n')

/** Only whole, standalone SSE events count. Unrecognized framing leaves completion unknown. */
export class ResponseEnd {
  private matched = 0
  private cr = false
  private emptyLine = true

  /**
   * Feed chunks in wire order so a terminal frame can span multiple chunks.
   * @param bytes - raw HTTP body bytes from the request-scoped Undici observer.
   */
  accept(bytes: Uint8Array): void {
    for (const byte of bytes) {
      if (this.cr && byte !== 10) this.matched = -1
      this.cr = byte === 13
      if (this.cr) continue
      if (this.matched >= 0 && byte === done[this.matched]) this.matched++
      else this.matched = byte === 10 && this.emptyLine ? 0 : -1
      this.emptyLine = byte === 10
    }
  }

  /** True only when the final bytes terminate the gateway's canonical DONE frame. */
  get complete(): boolean {
    return !this.cr && this.matched === done.length
  }
}
