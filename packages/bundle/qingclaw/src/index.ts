/** QingClaw distribution policy layered over the upstream Web application. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-tools'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'qingclaw-distribution'

/** Host services used to apply QingClaw policy to every live Agent. */
export const inject = ['agents', 'tools']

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
  ctx.on('agent/created', ({ agent }) => {
    applyQingclawWebPolicy(ctx, agent.ctx, agent)
  })
  ctx.on('agent-preset/selected', (sessionId) => {
    const agent = ctx.agents.get(sessionId)
    if (agent !== undefined) applyQingclawWebPolicy(ctx, agent.ctx, agent)
  })
}
