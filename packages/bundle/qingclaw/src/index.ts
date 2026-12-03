/** QingClaw distribution policy layered over the upstream Web application. */
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-tool-todo'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'qingclaw-todo-review': { kind: 'qingclaw-todo-review'; form: 'instructions' }
  }
}

/** Cordis plugin name used by loader diagnostics. */
export const name = 'qingclaw-distribution'

/** Host services used to apply QingClaw policy to every live Agent. */
export const inject = ['agents', 'tools', 'sessionProjections']

const WEB_SEARCH_TOOL = 'web_search'

/** Provider id the QingClaw account plugin registers for paid web retrieval. */
const QINGCLAW_TOOLS_PROVIDER = 'qingclaw-tools'

/** Web registry surface this policy reads; absent when the deployment mounts no web seam. */
interface WebProviderDirectory {
  listProviders(): { readonly search: readonly { readonly id: string }[] }
}

/**
 * Hide inherited Web Search from one Agent while preserving every other tool.
 * Presets without Web Search need no restriction.
 * @param agentContext - Agent-scoped context that owns the restriction.
 * @param scope - Agent scope used to inspect its inherited preset tools.
 */
export function restrictQingClawWebSearch(agentContext: Context, scope: object): void {
  if (agentContext.tools.get(WEB_SEARCH_TOOL, scope) === undefined) return
  agentContext.tools.restrict({ deny: [WEB_SEARCH_TOOL] })
}

/**
 * Whether the paid QingClaw retrieval provider is registered for search.
 * @param ctx - bundle context.
 * @returns true when the provider can serve this agent's searches.
 */
export function qingclawSearchAvailable(ctx: Context): boolean {
  const web = ctx.get('web') as WebProviderDirectory | undefined
  return web?.listProviders().search.some(provider => provider.id === QINGCLAW_TOOLS_PROVIDER) === true
}

/**
 * Keep Web Search only while its QingClaw backend is registered, so a preset
 * never exposes a paid tool without the provider that bills it.
 * @param ctx - bundle context that owns the web service.
 * @param agentContext - Agent-scoped context that owns the restriction.
 * @param scope - Agent scope used to inspect its inherited preset tools.
 */
export function applyQingclawWebPolicy(ctx: Context, agentContext: Context, scope: object): void {
  if (qingclawSearchAvailable(ctx)) return
  restrictQingClawWebSearch(agentContext, scope)
}

/**
 * Apply QingClaw-only Agent policy without replacing upstream preset declarations.
 * @param ctx - QingClaw bundle plugin context.
 */
export function apply(ctx: Context): void {
  // The stopping hook also runs for terminal tools and output limits. Only a
  // normal model answer can request a checklist review.
  const answeredTurn = new WeakMap<Session, number>()
  const reviewed = new WeakSet<AbortSignal>()
  const checklistSteps = new WeakSet<Session>()
  ctx.on('session/event', (session, event) => {
    if (event.type === 'step/end' || event.type === 'turn/end') checklistSteps.delete(session)
    if (event.type !== 'assistant/message') return
    const { message, stream, turn } = event.data
    if (lastAssistantStreamChunk(stream, 'finish')?.reason.kind === 'stop'
      && !message.content.some(block => block.type === 'tool-call')) {
      answeredTurn.set(session, turn)
    } else {
      answeredTurn.delete(session)
    }
  })
  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (signal.aborted || reviewed.has(signal) || answeredTurn.get(agent.session) !== turn) return
    if (!ctx.tools.get('todo_write', agent)) return
    const todos = ctx.sessionProjections.snapshot(agent.session, ['todos']).values.todos
    if (!todos?.some(item => item.status !== 'completed')) return

    reviewed.add(signal)
    agent.steer(createUserMessage({
      source: { kind: 'qingclaw-todo-review', form: 'instructions' },
      content: [{ type: 'text', text:
        'Review the current todo list against the work already done in this turn. '
        + 'Call todo_write with the complete list and accurate statuses. Leave unfinished items open. '
        + 'Only update the checklist, then finish without repeating your previous answer.\n'
        + JSON.stringify(todos) }],
    }))
  })
  ctx.on('agent/pre-step', async ({ agent, messages }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || messages.length !== 1 || messages[0]?.source.kind !== 'qingclaw-todo-review') return decision
    if (!decision.messages.includes(messages[0])) return decision
    checklistSteps.add(agent.session)
    return { ...decision, concludeAfterTools: true }
  })
  ctx.tools.guard((exec) => {
    if (exec.agent === undefined || exec.toolSet === undefined || !checklistSteps.has(exec.agent.session)) return
    // PTC routes its nested tools through this same guard.
    if (exec.name !== 'todo_write' && exec.name !== RUN_CODE_NAME) return 'This checklist review only updates todos.'
  })
  ctx.on('agent/created', ({ agent }) => {
    applyQingclawWebPolicy(ctx, agent.ctx, agent)
  })
  ctx.on('agent-preset/selected', (sessionId) => {
    const agent = ctx.agents.get(sessionId)
    if (agent !== undefined) applyQingclawWebPolicy(ctx, agent.ctx, agent)
  })
}
