import type { AssistantBlock, ConversationTimelineSnapshot, ModelRetryNode } from '@deepseek-ai/dsh-client-ui-conversation/client'

/**
 * Test whether Assistant blocks contain a user-facing reply rather than only
 * reasoning or Tool-call protocol material.
 * @param blocks - Assistant content blocks.
 * @returns whether the blocks contain visible reply content.
 */
export function hasAssistantReplyContent(blocks: readonly AssistantBlock[]): boolean {
  return blocks.some((block) => {
    if (block.kind === 'reasoning' || block.kind === 'tool-call') return false
    if (block.kind === 'text') return block.text.trim() !== ''
    return true
  })
}

/**
 * Check the current attempt's blocks, which the Assistant clears on each retry.
 * @param timeline - the live conversation timeline.
 * @param attempt - latest retry in an open Step.
 * @returns whether the model has started a block or settled this attempt.
 */
export function hasRetryResponse(timeline: ConversationTimelineSnapshot, attempt: ModelRetryNode): boolean {
  const step = timeline.turns.get(attempt.turn)?.steps.at(-1)
  if (step?.step !== attempt.step) return false
  const assistant = step.data.get('assistant-step')
  return assistant !== undefined && (assistant.status !== 'running' || assistant.blocks.length > 0)
}
