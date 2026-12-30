/** Bounded JSON reads for private gateway results. @module */
import { Buffer } from 'node:buffer'

/**
 * Read and decode one bounded JSON response without including private fragments in errors.
 * @param response - response to consume or cancel.
 * @param max - maximum decoded body size in bytes.
 * @returns parsed JSON or undefined for a missing, invalid or oversized result.
 */
export async function readBody(response: Response, max: number): Promise<unknown> {
  if (!response.body) return
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    if (Number(response.headers.get('content-length')) > max) return
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) return
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => { /* No further reads are needed after a terminal response. */ })
  }
  // A parse exception can include fragments of the private response.
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString())
  } catch (_invalidJson) {
    return undefined
  }
}
