/** Opt-in request projection for routes that can recover document renders from local attachments. */
import type { Context } from '@deepseek-ai/cordis'
import { offloadedImageText, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, RequestMessage, ToolCallBlock, ToolCallId, ToolResultMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-fs'

function isRender(call: ToolCallBlock): boolean {
  if (call.name !== 'document_render' && call.name !== 'office_render') return false
  let args: unknown
  try { args = JSON.parse(call.arguments) } catch (_incompleteArguments) { return false }
  return typeof args === 'object' && args !== null && 'input' in args && typeof args.input === 'string'
    && /\.(?:docx?|xlsx?|pptx?|od[stp]|pdf)$/iu.test(args.input)
}

/**
 * Pair successful document results with their render calls in the same batch.
 * @param messages - ordered request messages, including parallel tool calls.
 * @returns the exact tool messages eligible to carry document previews.
 */
export function documentRenderResults(messages: readonly RequestMessage[]): ReadonlySet<ToolResultMessage> {
  const results = new Set<ToolResultMessage>()
  const renders = new Map<ToolCallId, boolean>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      renders.clear()
      for (const block of message.content) {
        if (block.type === 'tool-call') renders.set(block.id, !renders.has(block.id) && isRender(block))
      }
    } else if (message.role === 'tool' && renders.get(message.toolCallId)) {
      renders.delete(message.toolCallId)
      if (!message.isError && message.source.callId === message.toolCallId
        && message.content.some(block => block.type === 'image' && !block.offloaded)) results.add(message)
    }
  }
  return results
}

/**
 * Send handles after the next assistant reply, keeping every pending page through retries.
 * Only the outbound copy changes. Unmapped images and explicit re-reads retain their pixels.
 * @param ctx - route host supplying attachment and execution-world path mappings.
 * @param messages - immutable request history.
 * @returns the same list unless a completed preview can be recovered.
 */
export function projectDocumentPreviews(ctx: Context, messages: RequestMessage[]): RequestMessage[] {
  const boundary = messages.findLastIndex(message => message.role === 'assistant'
    && message.content.some(block => block.type === 'tool-call' || (block.type === 'text' && block.text.trim().length > 0)))
  if (boundary < 2) return messages
  const attachments = ctx.get('attachments')
  const fs = ctx.get('fs')
  if (!attachments || !fs) return messages
  const results = documentRenderResults(messages)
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
