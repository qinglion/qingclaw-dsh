/** Resume a partial QingClaw answer without replaying actions or switching models. */
import { addAbortListener } from 'node:events'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { assistantStreamChunks, createUserMessage, lastAssistantStreamChunk, type MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
import { continuationBalance, installContinueWork } from './continue-work.ts'
import { pruneForContinuation } from './lean-continuation.ts'
import { isPrimaryConversation } from './primary-conversation.ts'

const brief = 'Give the user the useful result first, in their language. Keep the answer concise. '
  + 'Use existing evidence and completed work. Avoid broad rereads and split any essential work into small, verifiable steps. '
  + 'If the task cannot be finished, report what is ready, what remains uncertain and the smallest next step.'
const recover = 'The last response ended before a complete answer was available. '
  + 'Give a short answer from confirmed results only. Do not use tools. Never claim an unfinished action ran. '
  + 'If work remains, identify it and explain how to proceed. Use the language of the user.'
const resume = 'The user chose to continue the unfinished task with a smaller budget. '
  + 'Continue from verified progress. Earlier tool results may be abbreviated. Respect all prior constraints and approvals. '
  + 'Never repeat completed actions or replay unfinished tool arguments. Check uncertain effects before acting. ' + brief

function continuation(message: UserMessage): boolean {
  return message.source.kind === 'qingclaw-output-continuation' || message.source.kind === 'qingclaw-lean-continuation'
}

/**
 * Automatic recovery is text-only and limited to one follow-up per primary user turn.
 * A deliberate continuation may start fresh tool calls under the ordinary policy.
 * @param ctx - QingClaw distribution context.
 * @param excerptChars - length of each excerpt kept during local pruning.
 * @returns sessions exempt from paid checklist review on a reduced or recovery step.
 */
export function installOutputContinuation(ctx: Context, excerptChars: number): WeakSet<Session> {
  let grantEpoch = 0
  ctx.on('deepseek-account/signed-out', () => { grantEpoch++ })
  const userTurns = new WeakMap<Session, number>()
  const partial = new WeakMap<Session, { model: string; text: string }>()
  const queued = new WeakMap<Session, { id: MessageId; model: string; grantEpoch: number }>()
  const skipReview = new WeakSet<Session>()
  const textOnly = new WeakSet<Session>()
  const guidance = new WeakMap<Session, 'needed' | 'given'>()

  function enqueue(agent: Agent, model: string, message: UserMessage): void {
    queued.set(agent.session, { id: message.id, model, grantEpoch })
    agent.followup(message)
  }
  installContinueWork(ctx, (agent, model) => {
    enqueue(agent, model, createUserMessage({
      source: { kind: 'qingclaw-lean-continuation', form: 'instructions' },
      content: [{ type: 'text', text: resume }],
    }))
  })

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      userTurns.delete(session)
      partial.delete(session)
      skipReview.delete(session)
      textOnly.delete(session)
      guidance.delete(session)
    }
    if (event.type === 'user/message' && event.data.source.kind === 'user') userTurns.set(session, grantEpoch)
    if (event.type !== 'assistant/message') return
    partial.delete(session)
    if (userTurns.get(session) !== grantEpoch || !isPrimaryConversation(session)) return
    const { stream, message } = event.data
    if (message.source.provider !== 'deepseek-account') return
    const finish = lastAssistantStreamChunk(stream, 'finish')
    const { requestedMaxTokens, effectiveMaxTokens } = finish?.requestTiming ?? {}
    if (typeof requestedMaxTokens === 'number' && typeof effectiveMaxTokens === 'number'
      && effectiveMaxTokens > 0 && effectiveMaxTokens < requestedMaxTokens) {
      skipReview.add(session)
      // Only guide a step the agent already owes. Do not start another paid request on a reduced allowance.
      if (finish?.reason.kind === 'tool-calls' && !guidance.has(session)) guidance.set(session, 'needed')
      return
    }
    if (finish?.reason.kind !== 'max-tokens') return
    const incompleteTool = message.content.some(block => block.type === 'tool-call')
      || assistantStreamChunks(stream, 'block-start').some(block => block.blockType === 'tool-call')
    const text = message.content.findLast(block => block.type === 'text' && block.text.trim())
    if (incompleteTool || text?.type !== 'text') {
      partial.set(session, { model: message.source.model, text: recover })
      return
    }
    const separator = /[,，、:：;；]$/u.exec(text.text.trimEnd())?.[0]
    let prompt = 'The previous answer reached its output limit. Append only the missing text in the same language and format. '
      + 'Your reply will follow the previous text exactly. Finish concisely. Do not repeat any text or punctuation, use tools, or repeat actions.'
    if (separator) prompt += ' The separator "' + separator + '" is already present. Start directly with the next item.'
    partial.set(session, { model: message.source.model, text: prompt })
  })

  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    const output = partial.get(agent.session)
    const superseded = () => signal.aborted || agent.inbox.nextStep.length || agent.inbox.nextTurn.length
    if (!output || superseded()) return
    partial.delete(agent.session)
    const account = ctx.get('deepseekAccount')
    if (account) {
      // An account read may outlive the turn. Stopping must not wait for its network timeout.
      const cancelled = Promise.withResolvers<void>()
      const listener = addAbortListener(signal, () => { cancelled.resolve() })
      try {
        const balance = await Promise.race([continuationBalance(account, true).catch(() => 'unavailable'), cancelled.promise])
        if (balance !== 'ready') return
      } finally {
        listener[Symbol.dispose]()
      }
    }
    const choice = agent.model.current()
    if (userTurns.get(agent.session) !== grantEpoch || superseded()
      || choice?.provider !== 'deepseek-account' || choice.model !== output.model) return
    enqueue(agent, output.model, createUserMessage({
      source: { kind: 'qingclaw-output-continuation', form: 'instructions' },
      content: [{ type: 'text', text: output.text }],
    }))
  })

  ctx.on('agent/created', ({ agent }) => {
    // A restored instruction has no live model choice. Remove it before it can consume the user's wakeup.
    for (const message of [...agent.inbox.nextTurn]) {
      if (continuation(message)) agent.inbox.remove(message.id)
    }
  })

  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    const pending = queued.get(agent.session)
    if (pending && message.source.kind === 'user' && agent.inbox.remove(pending.id)) queued.delete(agent.session)
  })

  ctx.on('agent/pre-step', async ({ agent, messages, modelSelection, signal }, next): Promise<PreStepDecision> => {
    const { session } = agent
    const followup = messages.find(continuation)
    const pending = queued.get(session)
    const matches = () => {
      const choice = agent.model.current()
      return pending && pending.grantEpoch === grantEpoch && pending.id === followup?.id && messages.length === 1
        && modelSelection.provider === 'deepseek-account' && modelSelection.model === pending.model
        && choice?.provider === modelSelection.provider && choice.model === pending.model
    }
    // Trim before the ordinary pressure check can spend credits on a summary.
    const pruned = followup?.source.kind === 'qingclaw-lean-continuation' && matches()
      && await pruneForContinuation(agent, signal, excerptChars)
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    if (!followup) {
      if (guidance.get(session) !== 'needed' || modelSelection.provider !== 'deepseek-account'
        || decision.messages.some(m => m.source.kind === 'user')) return decision
      guidance.set(session, 'given')
      return { ...decision, messages: [...decision.messages, createUserMessage({
        source: { kind: 'qingclaw-brief-delivery', form: 'instructions' },
        content: [{ type: 'text', text: brief }],
      })] }
    }
    queued.delete(session)
    if (!matches() || !decision.messages.includes(followup)) {
      if (messages.length === 1) return { kind: 'enter', messages: [] }
      return { ...decision, messages: decision.messages.filter(message => !continuation(message)) }
    }
    skipReview.add(session)
    if (followup.source.kind === 'qingclaw-lean-continuation') {
      return pruned ? { ...decision, startsRequestSeries: true } : decision
    }
    textOnly.add(session)
    return { ...decision, concludeAfterTools: true }
  }, { prepend: true })
  const reason = 'An automatic continuation can only finish the text.'
  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    if (exec.agent && exec.toolStep && textOnly.has(exec.agent.session)) return { kind: 'deny', reason }
    return next()
  }, { prepend: true })
  ctx.tools.guard((exec) => {
    if (exec.agent && exec.toolStep && textOnly.has(exec.agent.session)) return reason
  })
  return skipReview
}
