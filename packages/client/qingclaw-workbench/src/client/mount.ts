/** Source-safe lifecycle for the QingClaw Workbench Remote and its three slot contributions. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@qinglion/dsh-client-ui-qingclaw-platform/client'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-account/client'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@qinglion/dsh-qingclaw-workbench/remote'
import { skillDirectory } from './skill-directory.ts'
import { installSkillReferences } from './SkillReference.tsx'
import { SkillTrigger } from './SkillTrigger.tsx'
import { ExperimentalPluginsButton } from './ExperimentalPluginsButton.tsx'
import { WorkbenchPage, type WorkbenchPageInjected } from './WorkbenchPage.tsx'
import { WorkbenchNoticeToast, type WorkbenchNoticeInjected } from './WorkbenchNoticeToast.tsx'
import { WorkbenchCatalogIcon } from './WorkbenchPanelIcon.tsx'
import { de, en, es, fr, ja, NS, pt, ru, zh } from './locales.ts'
import { createWorkbenchPluginStore } from './workbench-plugin-store.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    /** Opens the experimental plugin list from the QingClaw catalog header. */
    'qingclaw.workbench.experimental': { kind: 'single'; scope: 'root'; owner: Record<never, never> }
  }
}

/** Shared id used by the sidebar entry and its main panel. */
export const PANEL_ID = 'qingclaw-workbench' as MainPanelId

/** Register dictionaries, the sidebar/main pair, and the overlay that reports operation failures.
 * @param ctx - client plugin context supplying the Remote, slots, locale, and the account page channel.
 */
export function registerWorkbenchUi(ctx: Context): void {
  ctx.effect(
    () => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }),
    'qingclaw-workbench: dictionaries',
  )
  const t = ctx.locale.bind(NS)
  const storeFor = installSkillReferences(ctx)
  const pluginStore = createWorkbenchPluginStore(ctx)
  ctx.effect(() => () => { pluginStore.dispose() }, 'qingclaw-workbench: catalog')
  const desktop = (globalThis as typeof globalThis & {
    dshDesktop?: { protocolVersion: number; updates?: { open(): Promise<void> } }
  }).dshDesktop
  const updates = desktop?.protocolVersion === 1 ? desktop.updates : undefined
  const injected = (): WorkbenchPageInjected => ({
    ...(updates && { openClientUpdate: () => updates.open() }),
    pluginStore,
    directory: skillDirectory(ctx, storeFor),
    hooks: { locale: ctx.locale },
    openSubscriptionPage: (onReturned) => { ctx.qingclawPlatform.open('pricing', onReturned) },
  })
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left',
    id: 'qingclaw-skills',
    order: 31,
    locale: NS,
    inject: sessionId => ({ directory: skillDirectory(ctx, storeFor, sessionId) }),
  }, SkillTrigger))
  // Failures outlive the market panel, so the shell overlay owns their toast.
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'qingclaw-workbench-notice',
    locale: NS,
    inject: (): WorkbenchNoticeInjected => ({
      hooks: { notice: { getSnapshot: () => pluginStore.notice(), subscribe: pluginStore.subscribe } },
      dismissNotice: () => { pluginStore.dismissNotice() },
    }),
  }, WorkbenchNoticeToast))
  // Keep the navigation entry and its target transactional across late slot declarations.
  ctx.slots.inject('main', () => ctx.slots.inject('sidebar.panellist', function* () {
    yield ctx.slots.register({
      name: 'main',
      key: PANEL_ID,
      locale: NS,
      inject: injected,
      children: { 'qingclaw.workbench.experimental': { kind: 'single', scope: 'root' } },
    }, WorkbenchPage)
    yield ctx.slots.register({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: -20,
      label: () => t('panel'),
      locale: NS,
    }, WorkbenchCatalogIcon)
  }))
  ctx.inject(['pluginNavigation'], (scope) => {
    scope.slots.inject('qingclaw.workbench.experimental', () => scope.slots.register({
      name: 'qingclaw.workbench.experimental',
      locale: NS,
      inject: () => ({
        openExperimental: () => { scope.pluginNavigation.openExperimental(() => { scope.layout.selectPanel(PANEL_ID) }) },
      }),
    }, ExperimentalPluginsButton))
  })
}

/**
 * Mount this bundle-local Remote contribution, then install UI once its namespace exists.
 * @param ctx - client receiving the remote and UI contributions.
 * @param contribution - Host workbench namespace supplied by this bundle.
 * @returns disposer for the UI and its remote namespace.
 */
export async function mountWorkbench(
  ctx: Context,
  contribution: TypertRemoteContribution,
): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(contribution)
  const ui = ctx.inject(
    ['remote:qingclawWorkbench', 'remote:pluginManager', 'accountUi', 'layout', 'slots', 'locale'],
    registerWorkbenchUi,
  )
  try {
    await ui
  } catch (error) {
    await ui.dispose()
    await disposeRemote()
    throw error
  }
  return async () => {
    await ui.dispose()
    await disposeRemote()
  }
}
