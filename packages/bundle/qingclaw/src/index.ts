/** QingClaw distribution policy layered over the upstream Web application. */
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, HarnessError, lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-web'
import type {} from '@deepseek-ai/dsh-tool-todo'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import { installOutputContinuation } from './output-continuation.ts'
import { installOfficeReader } from './office-read-tool.ts'
import { guardGoalCapacity } from './goal-capacity.ts'
import { installToolDiscovery } from './tool-discovery.ts'
import { installOfficeToolCompat } from './office-tool-compat.ts'
import { isPrimaryConversation } from './primary-conversation.ts'
import { installSessionRename } from './session-rename.ts'
import { installMigrationPolicy } from './migration.ts'
import { installScriptOutcome } from './script-outcome.ts'
import { installReadCoverage } from './read-coverage.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'qingclaw-word-preview': { kind: 'qingclaw-word-preview'; form: 'notice'; summary: string }
    'qingclaw-lean-continuation': { kind: 'qingclaw-lean-continuation'; form: 'instructions' }
    'qingclaw-brief-delivery': { kind: 'qingclaw-brief-delivery'; form: 'instructions' }
    'qingclaw-output-continuation': { kind: 'qingclaw-output-continuation'; form: 'instructions' }
    'qingclaw-followup': { kind: 'qingclaw-followup'; form: 'instructions' }
    'qingclaw-migration': { kind: 'qingclaw-migration'; form: 'instructions' }
    'qingclaw-tool-discovery': { kind: 'qingclaw-tool-discovery'; form: 'instructions' }
    'qingclaw-script-outcome': { kind: 'qingclaw-script-outcome'; form: 'notice'; summary: string }
    'qingclaw-read-coverage': { kind: 'qingclaw-read-coverage'; form: 'notice'; summary: string }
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

/**
 * Hide inherited Web Search from one Agent while preserving every other tool.
 * A deny mask also covers asynchronous registrations after Agent creation.
 * @param agentContext - Agent-scoped context that owns the restriction.
 * @param _scope - retained for callers that pass the Agent scope explicitly.
 * @returns the disposer that lifts this restriction.
 */
export function restrictQingClawWebSearch(agentContext: Context, _scope?: object): () => void {
  const liftTools = agentContext.tools.restrict({ deny: [WEB_SEARCH_TOOL] })
  // Upstream's Web guidance follows provider readiness, which stays true when
  // a missing provider will report a structured error on execution.
  const liftGuidance = agentContext.systemPrompt.section({
    name: 'tool:web_search',
    order: agentContext.systemPrompt.getSectionOrder('TOOL_WEB_SEARCH'),
    text: '',
  })
  return () => { liftGuidance(); liftTools() }
}

/**
 * Whether the paid QingClaw retrieval provider is registered for search.
 * @param ctx - bundle context.
 * @returns true when the provider can serve this agent's searches.
 */
export function qingclawSearchAvailable(ctx: Context): boolean {
  const web = ctx.get('web')
  return web?.listProviders().search.some(provider => provider.id === QINGCLAW_TOOLS_PROVIDER) === true
}

/**
 * Keep Web Search only while its QingClaw backend is registered, so a preset
 * never exposes a paid tool without the provider that bills it.
 * @param ctx - bundle context that owns the web service.
 * @param agentContext - Agent-scoped context that owns the restriction.
 * @param _scope - retained for callers that pass the Agent scope explicitly.
 * @returns the disposer for a new restriction when the provider is missing.
 */
export function applyQingclawWebPolicy(ctx: Context, agentContext: Context, _scope?: object): (() => void) | undefined {
  if (!qingclawSearchAvailable(ctx)) return restrictQingClawWebSearch(agentContext)
}

/** QingClaw distribution options for a mounted preset. */
export interface Config {
  /** Support the scoped Chat row saved in profiles before 0.3.0-rc.4. */
  chatToolsOnly?: boolean
  /** Maximum code points retained at either end of an older tool result on explicit continuation. */
  continuationExcerptChars?: number
}

/**
 * Apply distribution policy at the root or restrict inherited QingClaw tools
 * for the lifetime of the lightweight Chat preset.
 * @param ctx - QingClaw bundle plugin context.
 * @param config - only the Chat preset mounts the scoped tool policy.
 */
export function apply(ctx: Context, config?: Config): void {
  if (config?.chatToolsOnly) {
    // Older saved presets load this row in place of the native registry.
    // Keep their inherited-tool policy without mounting global services twice.
    ctx.tools.restrict({ deny: [
      'audio_generate', 'image_generate', 'video_generate', 'video_get', 'media_get', 'media_capabilities',
      'parse_document', 'transcribe_audio', 'rename_current_session',
    ] })
    return
  }
  installOfficeToolCompat(ctx)
  installToolDiscovery(ctx)
  ctx.tools.guard(guardGoalCapacity)
  installReadCoverage(ctx)
  installMigrationPolicy(ctx)
  installScriptOutcome(ctx)
  installSessionRename(ctx)
  const excerptChars = config?.continuationExcerptChars ?? 512
  if (!Number.isSafeInteger(excerptChars) || excerptChars <= 0) throw new HarnessError('continuationExcerptChars must be a positive integer', 'QINGCLAW_INVALID_CONFIG')
  const skipReview = installOutputContinuation(ctx, excerptChars)
  // The stopping hook also runs for terminal tools and output limits. Only a
  // normal model answer can request a checklist review.
  const answeredTurn = new WeakMap<Session, number>()
  const reviewed = new WeakSet<AbortSignal>()
  const checklistSteps = new WeakSet<Session>()
  ctx.on('session/event', (session, event) => {
    if (event.type === 'step/end' || event.type === 'turn/end') checklistSteps.delete(session)
    if (event.type !== 'assistant/message') return
    const { message, stream, turn } = event.data
    if (!skipReview.has(session) && lastAssistantStreamChunk(stream, 'finish')?.reason.kind === 'stop'
      && !message.content.some(block => block.type === 'tool-call')) {
      answeredTurn.set(session, turn)
    } else {
      answeredTurn.delete(session)
    }
  })
  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (signal.aborted || reviewed.has(signal) || answeredTurn.get(agent.session) !== turn) return
    if (!ctx.tools.getRegistration('todo_write', agent)) return
    const todos = ctx.sessionProjections.getProjections(agent.session, ['todos']).values.todos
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
  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    // Only admitted mid-turn user input needs a reminder. Queued input wakes a new turn.
    if (step > 1 && !decision.concludeAfterTools && isPrimaryConversation(agent.session)) {
      const lastUser = decision.messages.findLastIndex(message => message.source.kind === 'user')
      if (lastUser >= 0) {
        const admitted = [...decision.messages]
        admitted.splice(lastUser + 1, 0, createUserMessage({
          source: { kind: 'qingclaw-followup', form: 'instructions' },
          content: [{ type: 'text', text:
            'Address the latest user input first. Respect requests to stop or change direction. '
            + 'Before further tool calls, give any answer or deliverable already available and a brief factual update '
            + 'unless the user requested otherwise. Continue the remaining work as directed.' }],
        }))
        return { ...decision, messages: admitted }
      }
    }
    if (messages.length !== 1 || messages[0]?.source.kind !== 'qingclaw-todo-review') return decision
    if (!decision.messages.includes(messages[0])) return decision
    checklistSteps.add(agent.session)
    return { ...decision, concludeAfterTools: true }
  })
  ctx.tools.guard((exec) => {
    if (exec.agent === undefined || exec.toolStep === undefined || !checklistSteps.has(exec.agent.session)) return
    // PTC routes its nested tools through this same guard.
    if (exec.name !== 'todo_write' && exec.name !== RUN_CODE_NAME) return 'This checklist review only updates todos.'
  })
  const searchRestrictions = new Map<Agent, () => void>()
  function refreshSearch(agent: Agent): void {
    const lift = searchRestrictions.get(agent)
    if (lift !== undefined) {
      if (qingclawSearchAvailable(ctx)) {
        lift()
        searchRestrictions.delete(agent)
      }
      return
    }
    const restriction = applyQingclawWebPolicy(ctx, agent.ctx)
    if (restriction !== undefined) searchRestrictions.set(agent, restriction)
  }
  const refreshAll = () => { for (const agent of ctx.agents.list()) refreshSearch(agent) }
  ctx.on('agent/created', ({ agent }) => { refreshSearch(agent) })
  ctx.on('agent/disposed', ({ agent }) => { searchRestrictions.delete(agent) })
  ctx.on('web/providers-changed', refreshAll)
  refreshAll()
  installOfficeReader(ctx)
  ctx.effect(() => () => { for (const lift of searchRestrictions.values()) lift() }, 'qingclaw.search-restrictions')
}
