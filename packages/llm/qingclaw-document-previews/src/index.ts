/** Opt-in request projection for routes that can recover previews from local attachments. */
import type { Context } from '@deepseek-ai/cordis'
import { offloadedImageText, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, RequestMessage, ToolCallBlock, ToolCallId, ToolResultMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-fs'

// Use execution-world paths recorded by the tool, never the current host's
// TMPDIR, file extensions, image names, or content hashes shared with uploads.
function temporaryPath(path: string): string | undefined {
  if (/[\r\n\0<>]/u.test(path) || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/u.test(path)) return
  if (/^\/(?:private\/)?(?:tmp|var\/folders\/[^/]+\/[^/]+\/T)\//u.test(path)) {
    return path.replace(/^\/private\//u, '/')
  }
  const windows = path.replaceAll('\\', '/')
  if (/^[a-z]:\/(?:users\/[^/]+\/appdata\/local\/temp|windows\/temp)\//iu.test(windows)) return windows.toLowerCase()
}

function previewCall(call: ToolCallBlock, reads: boolean): true | string | undefined {
  const render = call.name === 'document_render' || call.name === 'office_render'
  if (!render && call.name !== 'read' && !(reads && call.name === 'read_image')) return
  let args: unknown
  try { args = JSON.parse(call.arguments) } catch (_incompleteArguments) { return }
  if (typeof args !== 'object' || !args) return
  if (call.name === 'read') {
    if ('visual' in args && args.visual === true && 'file_path' in args && typeof args.file_path === 'string'
      && /\.docx?$/iu.test(args.file_path) && 'images' in args && Array.isArray(args.images)
      && args.images.length && args.images.every(id => Number.isSafeInteger(id) && id > 0)) return true
    return
  }
  if (render) {
    if ('input' in args && typeof args.input === 'string' && /\.(?:docx?|xlsx?|pptx?|od[stp]|pdf)$/iu.test(args.input)) return true
  } else if ('file_path' in args && typeof args.file_path === 'string') return temporaryPath(args.file_path)
}

function matchesRead(message: ToolResultMessage, path: string): boolean {
  const [label, image] = message.content
  if (message.content.length !== 2 || label?.type !== 'text' || image?.type !== 'image') return false
  const resolved = /^<path>([^<>\r\n]+)<\/path>\n<type>image<\/type>\n/u.exec(label.text)?.[1]
  return resolved !== undefined && temporaryPath(resolved) === path
}

function previewResults(messages: readonly RequestMessage[], reads: boolean): ReadonlySet<ToolResultMessage> {
  const results = new Set<ToolResultMessage>()
  const calls = new Map<ToolCallId, true | string | undefined>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      calls.clear()
      for (const block of message.content) {
        if (block.type === 'tool-call') calls.set(block.id, calls.has(block.id) ? undefined : previewCall(block, reads))
      }
    } else if (message.role === 'tool') {
      const preview = calls.get(message.toolCallId)
      calls.delete(message.toolCallId)
      if (preview && !message.isError && message.source.callId === message.toolCallId
        && (preview === true || matchesRead(message, preview))
        && message.content.some(block => block.type === 'image' && !block.offloaded)) results.add(message)
    }
  }
  return results
}

/**
 * Pair successful document results with their render calls in the same batch.
 * Converse uses this as a pixel allowlist, independent of history reduction.
 * @param messages - ordered request messages, including parallel tool calls.
 * @returns the exact tool messages eligible to carry document previews.
 */
export function documentRenderResults(messages: readonly RequestMessage[]): ReadonlySet<ToolResultMessage> {
  return previewResults(messages, false)
}

/**
 * Send handles after the next assistant reply, keeping every pending image through retries.
 * Only the outbound copy changes. Unmapped images and new reads retain their pixels.
 * @param ctx - route host supplying attachment and execution-world path mappings.
 * @param messages - immutable request history.
 * @param tools - ordinary vision requests may also recover temporary reads with read_image.
 * @returns the same list unless a completed preview can be recovered.
 */
export function projectDocumentPreviews(ctx: Context, messages: RequestMessage[], tools?: readonly ToolSchema[]): RequestMessage[] {
  const boundary = messages.findLastIndex(message => message.role === 'assistant'
    && message.content.some(block => block.type === 'tool-call' || (block.type === 'text' && block.text.trim().length > 0)))
  if (boundary < 2) return messages
  const attachments = ctx.get('attachments')
  const fs = ctx.get('fs')
  if (!attachments || !fs) return messages
  const results = previewResults(messages, tools?.some(tool => tool.name === 'read_image') === true)
  let projected: RequestMessage[] | undefined
  for (let i = 0; i < boundary; ++i) {
    const message = messages[i]
    if (message?.role !== 'tool' || !results.has(message)) continue
    let content: ContentBlock[] | undefined
    for (const [index, block] of message.content.entries()) {
      if (block.type !== 'image' || block.offloaded) continue
      const access = resolveImageAttachmentAccess(attachments, path => fs.processPathFromHostPath(path), block.attachment)
      if (!access?.readonlyPath) continue
      content ??= message.content.slice()
      content[index] = { type: 'text', text: offloadedImageText(block.attachment, access) }
    }
    if (content) {
      projected ??= messages.slice()
      projected[i] = { ...message, content }
    }
  }
  return projected ?? messages
}
