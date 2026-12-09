/**
 * QingClaw plugin hub, browser half: one composer entry that collects platform
 * plugin actions. The plugin mounts PluginHubRuntime (`ctx.qingclawPluginHub`),
 * installs the `qingclaw.pluginHub` dictionary, and registers a single
 * `conversation.input.left` cell whose menu is fed by the registry's own
 * observable. Platform plugins contribute rows through the service instead of
 * occupying composer slots themselves.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the ui-conversation SlotMap merge (conversation.input.left).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the renderer's slots service face (ctx.slots).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { PluginHubRuntime } from './service.ts'
import { de, en, es, fr, ja, NS, pt, ru, zh } from './locales.ts'
import { PluginHubTrigger } from './PluginHubTrigger.tsx'

export type { PluginHubContract, PluginHubItem, PluginHubScope } from './contract.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { qingclawPluginHub: PluginHubRuntime }
}

/** Services this plugin reads; it provides `qingclawPluginHub` for contributors. */
export const inject = ['locale', 'slots']

/**
 * Client plugin body: mount the registry, register the dictionaries, then claim
 * the composer cell once `conversation.input.left` is declared.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'qingclaw-plugin-hub: dictionaries')

  ctx.plugin(PluginHubRuntime)

  ctx.inject(['slots', 'qingclawPluginHub'], (scope: ClientContext) => {
    const hub = scope.qingclawPluginHub
    scope.slots.inject('conversation.input.left', () => scope.slots.register({
      name: 'conversation.input.left',
      id: 'qingclaw-plugin-hub',
      order: 30,
      locale: NS,
      inject: sessionId => ({
        hooks: { items: hub.items },
        run: (itemId: string) => { hub.run(itemId, sessionId) },
      }),
    }, PluginHubTrigger))
  })
}
