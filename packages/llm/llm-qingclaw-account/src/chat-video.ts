/** Transport projection of current, user-supplied video attachments. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { LlmError, type RequestMessage } from '@deepseek-ai/dsh-llm'

// Match gateway admission across the entire message, before encoding.
const MAX_VIDEO_BYTES = 16 << 20
const invalid = () => new LlmError('无法发送视频，请使用总计不超过 16 MiB 的 MP4 短片。', 'UNSUPPORTED_CONTENT')

/**
 * Keep file bytes out of the Session and the SDK text transcript. The SDK
 * translates normal messages, then its payload hook replaces only markers
 * minted for this request. User text and filesystem paths are never parsed.
 * @param ctx - account host with the content-addressed attachment store.
 * @param messages - projected input after generic file-handle substitution.
 * @param signal - cancels storage reads before inference.
 * @returns messages for the SDK and a one-request wire projection.
 */
export async function prepareChatVideo(ctx: Context, messages: RequestMessage[], signal?: AbortSignal) {
  const parts = new Map<string, string>()
  let remaining = MAX_VIDEO_BYTES
  const projected = messages.slice()
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'user' || !message.content.some(block => block.type === 'file')) continue
    const content = message.content.slice()
    for (const [i, block] of content.entries()) {
      if (block.type !== 'file') continue
      const ref = block.attachment
      const store = ctx.get('attachments')
      if (!store || parts.size >= 4 || !/\.mp4$/iu.test(ref.name) || ref.bytes < 16 || ref.bytes > remaining) throw invalid()
      const bytes = Buffer.alloc(ref.bytes)
      let offset = 0
      for await (const chunk of store.readFileStream(ref, signal)) {
        if (offset + chunk.length > ref.bytes) throw invalid()
        bytes.set(chunk, offset)
        offset += chunk.length
      }
      signal?.throwIfAborted()
      if (offset !== ref.bytes || bytes.toString('latin1', 4, 8) !== 'ftyp') throw invalid()
      remaining -= offset
      const key = randomUUID()
      parts.set(key, 'data:video/mp4;base64,' + bytes.toString('base64'))
      content[i] = { type: 'text', text: key }
    }
    projected[index] = { ...message, content }
  }
  return {
    messages: parts.size ? projected : messages,
    payload(body: unknown): unknown {
      if (!parts.size) return body
      if (!body || typeof body !== 'object') throw invalid()
      const rows: unknown = Reflect.get(body, 'messages')
      if (!Array.isArray(rows)) throw invalid()
      const pending = new Map(parts)
      const output = rows.map((row: unknown) => {
        if (!row || typeof row !== 'object' || Reflect.get(row, 'role') !== 'user') return row
        const raw: unknown = Reflect.get(row, 'content')
        const blocks: readonly unknown[] = typeof raw === 'string' ? [{ type: 'text', text: raw }] : Array.isArray(raw) ? raw : []
        let changed = false
        const content = blocks.map((block) => {
          if (!block || typeof block !== 'object' || Reflect.get(block, 'type') !== 'text') return block
          const key: unknown = Reflect.get(block, 'text')
          if (typeof key !== 'string' || !pending.has(key)) return block
          const url = pending.get(key)
          pending.delete(key)
          changed = true
          return { type: 'video_url', video_url: { url } }
        })
        return changed ? { ...row, content } : row
      })
      if (pending.size) throw invalid()
      return { ...body, messages: output }
    },
  }
}
