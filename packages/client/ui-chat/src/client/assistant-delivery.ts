import type { Context } from '@deepseek-ai/cordis'
import { lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm/assistant-stream'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { AssistantDelivery } from './contract/chat-nodes.ts'

/**
 * Extract the final attempt only. A model stop alone proves neither transport nor display.
 * @param event - A durable assistant message.
 * @returns A random correlation token and, only with protocol and HTTP evidence, elapsed time.
 */
export function assistantDelivery(event: SessionEvent<'assistant/message'>): (AssistantDelivery & { elapsedMs?: number }) | undefined {
  if (event.surfaceOp !== 'append' || event.data.interrupted || !Array.isArray(event.data.stream)) return
  const end = lastAssistantStreamChunk(event.data.stream, 'finish')
  if (end?.reason.kind !== 'stop' || !end.requestTiming) return
  const { deliveryOperationId, startedAt, responseBodyEndMs, sseEnd } = end.requestTiming
  if (typeof deliveryOperationId !== 'string' || typeof startedAt !== 'number') return
  const delivery = { operationId: deliveryOperationId, startedAt }
  return sseEnd === 'done' && typeof responseBodyEndMs === 'number'
    && Number.isSafeInteger(responseBodyEndMs) && responseBodyEndMs >= 0
    ? { ...delivery, elapsedMs: responseBodyEndMs } : delivery
}

/**
 * Observe a live publication, independently of view mounting or history replay.
 * @param ctx - Owner of the retained chat binding.
 * @param event - One appended durable message or assistant settlement.
 */
export function observeAssistantReceipt(ctx: Context, event: SessionEvent<'assistant/message'>): void {
  const delivery = assistantDelivery(event)
  if (delivery) ctx.emit('chat/assistant-settled', delivery)
}
