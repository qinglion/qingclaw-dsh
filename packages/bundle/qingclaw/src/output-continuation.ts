/** Resume a partial QingClaw answer without replaying actions or switching models. */
import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { assistantStreamChunks, createUserMessage, lastAssistantStreamChunk, type MessageId } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { isPrimaryConversation } from './primary-conversation.ts'

/**
 * Allow one additional text request for a primary user turn cut short by the model.
 * @param ctx - QingClaw distribution context.
 * @returns a set of sessions whose follow-up must skip checklist review.
 */
export function installOutputContinuation(ctx: Context): WeakSet<Session> {
  const userTurns = new WeakSet<Session>()
  const partial = new WeakMap<Session, { model: string; trailingSeparator: string }>()
  const queued = new WeakMap<Session, { id: MessageId; model: string }>()
  const continuing = new WeakSet<Session>()

  ctx.on('session/event', (session, event) => {
    if (event.type === 'step/end') continuing.delete(session)
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      userTurns.delete(session)
      partial.delete(session)
      continuing.delete(session)
    }
    if (event.type === 'user/message' && event.data.source.kind === 'user') userTurns.add(session)
    if (event.type !== 'assistant/message') return
    partial.delete(session)
    if (!userTurns.has(session) || !isPrimaryConversation(session)) return
    const { stream, message } = event.data
    if (message.source.provider !== 'deepseek-account' || lastAssistantStreamChunk(stream, 'finish')?.reason.kind !== 'max-tokens') return
    // The assembler can discard an incomplete tool call and retain its accompanying text.
    if (message.content.some(block => block.type === 'tool-call')
      || assistantStreamChunks(stream, 'block-start').some(block => block.blockType === 'tool-call')) return
    const text = message.content.findLast(block => block.type === 'text' && block.text.trim())
    if (text?.type !== 'text') return
    const trailingSeparator = /[,，、:：;；]$/u.exec(text.text.trimEnd())?.[0] ?? ''
    partial.set(session, { model: message.source.model, trailingSeparator })
  })

  ctx.on('agent/turn-stopping', ({ agent, signal }) => {
    const output = partial.get(agent.session)
    if (!output || signal.aborted || agent.inbox.nextStep.length || agent.inbox.nextTurn.length) return
    const { model, trailingSeparator } = output
    const choice = agent.model.current()
    if (choice?.provider !== 'deepseek-account' || choice.model !== model) return
    const message = createUserMessage({
      source: { kind: 'qingclaw-output-continuation', form: 'instructions' },
      content: [{ type: 'text', text: 'The previous answer reached its output limit. Append only the missing text in the same language and format. '
        + 'Your reply will follow the previous text exactly. Do not repeat any text or punctuation, use tools, or repeat actions.'
        + (trailingSeparator ? ' The separator "' + trailingSeparator + '" is already present. Start directly with the next item.' : '') }],
    })
    // The loop retains max-tokens for the entire original turn. Record the continuation separately.
    partial.delete(agent.session)
    queued.set(agent.session, { id: message.id, model })
    agent.followup(message)
  })

  ctx.on('agent/created', ({ agent }) => {
    // A restored instruction has no live model choice. Remove it before it can consume the user's wakeup.
    for (const message of [...agent.inbox.nextTurn]) {
      if (message.source.kind === 'qingclaw-output-continuation') agent.inbox.remove(message.id)
    }
  })

  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    const pending = queued.get(agent.session)
    if (pending && message.source.kind === 'user' && agent.inbox.remove(pending.id)) queued.delete(agent.session)
  })

  ctx.on('agent/pre-step', async ({ agent, messages, modelSelection, signal }, next): Promise<PreStepDecision> => {
    const followup = messages.find(m => m.source.kind === 'qingclaw-output-continuation')
    if (!followup) return next()
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    const pending = queued.get(agent.session)
    queued.delete(agent.session)
    if (pending?.id !== followup.id || modelSelection.provider !== 'deepseek-account'
      || modelSelection.model !== pending.model || messages.length !== 1 || !decision.messages.includes(followup)) {
      if (messages.length === 1) return { kind: 'enter', messages: [] }
      return { ...decision, messages: decision.messages.filter(message => message !== followup) }
    }
    continuing.add(agent.session)
    return { ...decision, concludeAfterTools: true }
  })
  ctx.tools.guard((exec) => {
    if (exec.agent && exec.toolStep && continuing.has(exec.agent.session)) return 'An automatic continuation can only finish the text.'
  })
  return continuing
}
