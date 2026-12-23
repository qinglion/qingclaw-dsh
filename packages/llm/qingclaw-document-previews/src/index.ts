/** Opt-in request projection for routes that can recover previews from local attachments. */
import type { Context } from '@deepseek-ai/cordis'
import { offloadedImageText, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, MessageId, RequestMessage, ToolCallBlock, ToolCallId, ToolResultMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-fs'

// Use execution-world paths recorded by the tool, never the current host's
// TMPDIR, file extensions, image names, or content hashes shared with uploads.
function imageReadPath(path: string, includeFiles: boolean): string | undefined {
  if (/[\r\n\0<>]/u.test(path) || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/u.test(path)) return
  if (/^\/(?:private\/)?(?:tmp|var\/folders\/[^/]+\/[^/]+\/T)\//u.test(path)) {
    return path.replace(/^\/private\//u, '/')
  }
  const windows = path.replaceAll('\\', '/')
  if (/^[a-z]:\/(?:users\/[^/]+\/appdata\/local\/temp|windows\/temp)\//iu.test(windows)) return windows.toLowerCase()
  // For non-temporary files require the exact absolute path in the result.
  if (includeFiles && /^(?:\/(?!\/)|[a-z]:[\\/])/iu.test(path)) return path
}

function previewCall(call: ToolCallBlock, reads: boolean, includeFiles: boolean): true | string | undefined {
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
  } else if ('file_path' in args && typeof args.file_path === 'string') return imageReadPath(args.file_path, includeFiles)
}

function matchesRead(message: ToolResultMessage, path: string): boolean {
  const [label, image] = message.content
  if (message.content.length !== 2 || label?.type !== 'text' || image?.type !== 'image') return false
  const resolved = /^<path>([^<>\r\n]+)<\/path>\n<type>image<\/type>\n/u.exec(label.text)?.[1]
  return resolved !== undefined && imageReadPath(resolved, true) === path
}

function continuation(message: RequestMessage): boolean {
  const [block] = message.content
  return message.content.length === 1 && block?.type === 'text' && /^(?:继续|continue)[。.!！]?$/iu.test(block.text.trim())
}

function reviewBoundary(messages: readonly RequestMessage[]): number {
  return messages.findLastIndex(message => message.role === 'assistant'
    && message.content.some(block => block.type === 'tool-call' || (block.type === 'text' && block.text.trim().length > 0)))
}

// Preserve earlier visual evidence while a follow-up is still unanswered.
function hasNewQuestion(messages: readonly RequestMessage[], boundary: number): boolean {
  for (let index = messages.length - 1; index > boundary; --index) {
    const message = messages[index]
    if (message?.role === 'user' && message.source?.kind === 'user' && !continuation(message)) return true
  }
  return false
}

function previewResults(messages: readonly RequestMessage[], reads: boolean, includeFiles: boolean) {
  const reviewed: ToolResultMessage[] = []
  const results = new Set<ToolResultMessage>()
  const calls = new Map<ToolCallId, true | string | undefined>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      calls.clear()
      for (const block of message.content) {
        if (block.type === 'tool-call') calls.set(block.id, calls.has(block.id) ? undefined : previewCall(block, reads, includeFiles))
      }
    } else if (message.role === 'tool') {
      const preview = calls.get(message.toolCallId)
      calls.delete(message.toolCallId)
      if (preview && !message.isError && message.source.callId === message.toolCallId
        && (preview === true || matchesRead(message, preview))
        && message.content.some(block => block.type === 'image' && !block.offloaded)) {
        if (preview === true || imageReadPath(preview, false)) results.add(message)
        else reviewed.push(message)
      }
    }
  }
  return { results, reviewed }
}

/**
 * Select smaller request variants only for previously reviewed, reopenable file reads.
 * The attachment store shares a variant across all occurrences of an ID. A pending
 * read, an upload or an unrelated tool using the same ID therefore vetoes the cap.
 * @param ctx - current attachment store and execution-world mappings.
 * @param messages - history after replacing older batches with read-only paths.
 * @param tools - current request declarations, including read_image when available.
 * @param retry - whether the gateway confirmed an interrupted upload in this step.
 * @param bytes - raw byte cap per preview, or zero to disable this projection.
 * @param through - last result in the failed prefix, excluding newer reads.
 * @returns per-attachment request limits, if any.
 */
export function reviewedImageLimits(
  ctx: Context, messages: readonly RequestMessage[], tools: readonly ToolSchema[] | undefined, retry: boolean, bytes: number,
  through?: MessageId,
): ReadonlyMap<string, number> | undefined {
  if (!bytes || !tools?.some(tool => tool.name === 'read_image' && !tool.deferLoading)) return
  const boundary = reviewBoundary(messages)
  if (boundary < 2) return
  const last = through === undefined ? -1 : messages.findIndex(message => message.role === 'tool' && message.id === through)
  const followUp = messages.findLast((message, index) => index > boundary
    && message.role === 'user' && message.source?.kind === 'user')
  const recovering = !retry && (!followUp || !continuation(followUp))
  if (recovering && last < 0) return
  const attachments = ctx.get('attachments')
  const fs = ctx.get('fs')
  if (!attachments || !fs) return
  const { reviewed } = previewResults(messages.slice(0, recovering ? Math.min(boundary, last + 1) : boundary), true, true)
  const eligible = new Set(reviewed)
  const protectedIds = new Set<string>()
  const limits = new Map<string, number>()
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type !== 'image' || block.offloaded) continue
      const ref = block.attachment
      if (ref.bytes <= bytes) continue
      if (message.role !== 'tool' || !eligible.has(message)
        || !resolveImageAttachmentAccess(attachments, path => fs.processPathFromHostPath(path), ref)?.readonlyPath) {
        protectedIds.add(ref.attachmentId)
      } else {
        limits.set(ref.attachmentId, bytes)
      }
    }
  }
  for (const id of protectedIds) limits.delete(id)
  return limits.size ? limits : undefined
}

/**
 * Pair successful document results with their render calls in the same batch.
 * Converse uses this as a pixel allowlist, independent of history reduction.
 * @param messages - ordered request messages, including parallel tool calls.
 * @returns the exact tool messages eligible to carry document previews.
 */
export function documentRenderResults(messages: readonly RequestMessage[]): ReadonlySet<ToolResultMessage> {
  return previewResults(messages, false, false).results
}

/**
 * Send handles after the next assistant reply, keeping every pending image through retries.
 * Only the outbound copy changes. Unmapped images and new reads retain their pixels.
 * @param ctx - route host supplying attachment and execution-world path mappings.
 * @param messages - immutable request history.
 * @param tools - ordinary vision requests may recover file reads with read_image.
 * @param batchSize - opt in to grouping reviewed non-temporary reads. Zero preserves them.
 * @returns the same list unless a completed preview can be recovered.
 */
export function projectDocumentPreviews(
  ctx: Context, messages: RequestMessage[], tools?: readonly ToolSchema[], batchSize = 0,
): RequestMessage[] {
  const boundary = reviewBoundary(messages)
  if (boundary < 2) return messages
  const attachments = ctx.get('attachments')
  const fs = ctx.get('fs')
  if (!attachments || !fs) return messages
  const reads = tools?.some(tool => tool.name === 'read_image') === true
  const batch = reads && batchSize > 0 && !hasNewQuestion(messages, boundary) ? batchSize : 0
  const { results, reviewed } = previewResults(messages.slice(0, boundary), reads, batch > 0)
  // Keep a full recent batch for comparison. Retire older batches together
  // so that each new page does not invalidate the entire cached prefix.
  if (batch > 0) {
    const retire = reviewed.length - reviewed.length % batch - batch
    for (const message of reviewed.slice(0, Math.max(0, retire))) results.add(message)
  }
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
