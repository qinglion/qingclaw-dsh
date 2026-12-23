/** Model-free trimming of earlier retrievals on an approved QingClaw continuation. @module */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction'
import type { ContentBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type SessionEventInput } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-token-meter'

// Never shorten a user's directions, tool arguments, authorization, or the
// record of a side effect. Treat unknown tools (including shell) conservatively.
const retrievals = new Set(['read', 'office_read', 'grep', 'glob', 'web_search', 'web_fetch'])
const instructionFile = /(?:AGENTS|CLAUDE|README|SKILL)\.md\b/i
const omission = '\n[Middle of this earlier retrieval omitted locally. Do not infer missing details or repeat paid requests.]\n'

/** Keep both ends of the text across blocks, leaving attachments in place. */
function excerpt(content: readonly ContentBlock[], chars: number): ContentBlock[] | null {
  const text = content.filter(block => block.type === 'text').map(block => block.text).join('')
  if (text.length <= 2 * chars + omission.length) return null
  // Bound temporary code-point arrays even for a multi-megabyte document.
  const head = Array.from(text.slice(0, 2 * chars)).slice(0, chars).join('')
  const tail = Array.from(text.slice(-2 * chars)).slice(-chars).join('')
  const end = text.length - tail.length
  if (end - head.length <= omission.length) return null
  const result: ContentBlock[] = []
  let offset = 0
  for (const block of content) {
    if (block.type !== 'text') {
      result.push(block)
      continue
    }
    const next = offset + block.text.length
    const prefix = block.text.slice(0, Math.max(0, head.length - offset))
    const marker = offset <= head.length && head.length < next ? omission : ''
    const suffix = block.text.slice(Math.max(0, end - offset))
    const kept = prefix + marker + suffix
    if (kept) result.push({ ...block, text: kept })
    offset = next
  }
  return result
}

/**
 * Shorten old, successful retrieval outputs without a model call. Preserve
 * the latest tool group in full, including parallel results. Only the derived
 * model history changes. Original transcript events stay intact on replay.
 * @param agent - primary agent resuming its own session.
 * @param signal - cancellation signal for admission to the resumed step.
 * @param excerptChars - Unicode code points retained at each end of a result.
 * @returns whether the caller needs to begin a fresh request series.
 */
export async function pruneForContinuation(agent: Agent, signal: AbortSignal, excerptChars: number): Promise<boolean> {
  const meter = agent.ctx.get('tokenMeter')
  const cancelled = () => signal.aborted
  if (!meter || cancelled()) return false
  const { session } = agent
  const messages = session.deriveMessages()
  const latest = messages.findLastIndex(message => message.role === 'assistant'
    && message.content.some(block => block.type === 'tool-call'))
  if (latest < 0) return false

  const { logRevision, nodes } = meter.measure(session)
  // Usage-only assistant events are surface nodes but derive no message.
  // Reject an ambiguous mapping and verify the exact event identity below.
  const visible = nodes.filter(node => node.heuristicTokens > 0)
  if (visible.length !== messages.length) return false
  const pending = new Map<ToolCallId, boolean>()
  const batch: SessionEventInput[] = []
  for (const [index, message] of messages.entries()) {
    if (index === latest) break
    if (message.role === 'assistant') {
      pending.clear()
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue
        // Ambiguous ids cannot establish which operation this result answers.
        pending.set(block.id, !pending.has(block.id) && retrievals.has(block.name) && !instructionFile.test(block.arguments))
      }
      continue
    }
    if (message.role !== 'tool' || !pending.get(message.toolCallId)) continue
    pending.delete(message.toolCallId)
    if (message.isError || message.source.callId !== message.toolCallId) continue
    const content = excerpt(message.content, excerptChars)
    if (!content) continue
    const node = visible[index]
    if (!node) return false
    const replacement = { ...message, content }
    if (meter.estimateMessage(replacement) >= node.heuristicTokens) continue
    const { seq } = node
    const [event] = await session.readEvents(SessionLogOffset(seq), SessionLogOffset(seq + 1))
    if (cancelled() || session.seq !== logRevision) return false
    if (event?.type !== 'tool/result' || event.data.message.id !== message.id) return false
    // Keep the shadow price and its replacement adjacent for meter replay.
    batch.push(
      ['compaction/prune', {
        shadowedRange: { start: seq, end: seq },
        shadowedSeqs: [seq],
        shadowedTokenCount: node.heuristicTokens,
      }],
      ['tool/result', { ...event.data, message: replacement }, {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      }],
    )
  }
  if (!batch.length) return false
  session.append(batch)
  return true
}
