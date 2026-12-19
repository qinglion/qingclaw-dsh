/** Keep one verbatim copy of identical text from repeated read-only calls in a user request. */
import type { RequestMessage, ToolCallBlock, ToolCallId, ToolSchema } from '@deepseek-ai/dsh-llm'

const reads = new Set(['read', 'parse_document', 'web_fetch', 'web_search', 'grep', 'glob'])
const minimumText = 2048

/**
 * Change only the account request, leaving the log and tool execution unchanged.
 * @param original - Active history before document and search previews.
 * @param projected - Same ordered history after previews, with replaced messages copied.
 * @param tools - Tools declared by this ordinary step, absent on auxiliary calls.
 * @returns A shallow copy only where a complete earlier result is still available.
 */
export function projectRepeatedReads(
  original: readonly RequestMessage[], projected: RequestMessage[], tools?: readonly ToolSchema[],
): RequestMessage[] {
  if (!tools?.some(tool => reads.has(tool.name))) return projected
  const available = new Set(tools.map(tool => tool.name))
  const calls = new Map<ToolCallId, ToolCallBlock | undefined>()
  const prior = new Map<string, { id: ToolCallId; text: string; count: number }>()
  let result: RequestMessage[] | undefined
  for (const [index, message] of original.entries()) {
    if (message.role === 'user' && (!message.source || message.source.kind === 'user')) {
      calls.clear()
      prior.clear()
    }
    if (message.role === 'assistant') {
      calls.clear()
      for (const block of message.content) {
        if (block.type === 'tool-call') calls.set(block.id, calls.has(block.id) ? undefined : block)
      }
    }
    if (message.role !== 'tool') continue
    const call = calls.get(message.toolCallId)
    calls.delete(message.toolCallId)
    if (!call || message.source.callId !== call.id || !reads.has(call.name) || !available.has(call.name)) continue
    const key = call.name + '\0' + call.arguments
    const block = message.content[0]
    // Never compare shortened projections. A recovered read after a failed or
    // changed result must be shown in full, even if it equals an older version.
    if (projected[index] !== message || message.isError || message.content.length !== 1
      || block?.type !== 'text' || block.text.length < minimumText || !/^[a-zA-Z0-9_.:-]{1,128}$/u.test(call.id)) {
      prior.delete(key)
      continue
    }
    const seen = prior.get(key)
    if (!seen || seen.text !== block.text || seen.id === call.id) {
      prior.set(key, { id: call.id, text: block.text, count: 1 })
      continue
    }
    ++seen.count
    const hint = seen.count >= 3 ? ' Reuse that result or change the request to get different information.' : ''
    const text = '[' + call.name + ' returned identical text ' + String(seen.count) + ' times. See tool call ' + seen.id + '.' + hint + ']'
    result ??= projected.slice()
    result[index] = { ...message, content: [{ type: 'text', text }] }
  }
  return result ?? projected
}
