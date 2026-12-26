import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-account/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
// Type-only: pulls the plugin-hub Context merge (ctx.qingclawPluginHub).
import type {} from '@qinglion/dsh-client-ui-qingclaw-plugin-hub/client'
import { createElement } from 'react'
import { IconCodeOutlineRegular, IconUploadOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { CreatorCenter, type CenterInputs } from './CreatorCenter.tsx'
import { PublishPanel, publishPrompt, type PublishInputs } from './PublishPanel.tsx'
import { PUBLISH_ID, PUBLISH_KIND, publishDefinition } from './publish-tab.ts'
import { de, en, es, fr, ja, NS, pt, ru, zh } from './locales.ts'

const PANEL = 'qingclaw-creator' as MainPanelId
export const inject = ['locale', 'slots', 'layout', 'remote.account', 'remote', 'accountUi', 'workspaces', 'uiWorkspace', 'sidebarRightTabs', 'sessions']

/** Mount the creator center only for the currently authenticated creator or administrator. */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'qingclaw-creator: locale')
  const t = ctx.locale.bind(NS)
  const { whenRole } = ctx.accountUi
  if (!whenRole) return
  ctx.effect(() => whenRole(['creator', 'admin'], (userId, signal) => {
    const attached = ctx.plugin({
      name: 'qingclaw-creator-account',
      apply(scope: Context) {
        const active = () => !signal.aborted
        const inputs: CenterInputs = {
          userId, hooks: { workspaces: scope.workspaces.list },
          resume(workspaceId) {
            if (!active()) return
            scope.uiWorkspace.startSession(workspaceId, { agentPreset: 'cordis' })
          },
        }
        const publish: PublishInputs = {
          directoryOf(sessionId) {
            return scope.sessions.list.getSnapshot().byId[sessionId]?.cwd
          },
          publish(sessionId, candidate) {
            if (!active()) return
            const session = scope.sessions.binding(sessionId)?.session
            if (!session) return
            void session.prompt([{ type: 'text', text: publishPrompt(candidate, t) }], 'queue').catch(() => undefined)
          },
        }
        scope.slots.inject('main', () => scope.slots.inject('sidebar.panellist', function* () {
          yield scope.slots.register({ name: 'main', key: PANEL, locale: NS, inject: () => inputs }, CreatorCenter)
          yield scope.slots.register({ name: 'sidebar.panellist', id: PANEL, order: -19, label: () => t('center'), locale: NS },
            ({ size }) => createElement(IconCodeOutlineRegular, { size }))
        }))
        // The publish page contributes its own guide card, so an empty right
        // Sidebar offers it beside the files, terminal, and browser doors.
        scope.effect(() => scope.sidebarRightTabs.register(publishDefinition(t)), 'qingclaw-creator: publish type')
        scope.effect(() => scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register(
          { name: 'sidebar.right.pane.tab', key: PUBLISH_ID, locale: NS, inject: () => publish }, PublishPanel)),
        'qingclaw-creator: publish page')
        // The publish page is a destination; its composer entry is one row in
        // the shared plugin collection, so this platform plugin never claims a
        // composer cell of its own.
        scope.inject(['qingclawPluginHub', 'sidebarRight'], (hubScope: Context) => {
          const sidebar = hubScope.sidebarRight
          hubScope.effect(() => hubScope.qingclawPluginHub.register({
            id: 'qingclaw-creator.publish',
            order: 40,
            icon: createElement(IconUploadOutlineRegular, { size: 16 }),
            label: () => t('publishTitle'),
            description: () => t('publishDescription'),
            run: ({ sessionId }) => {
              // The page shows the right Sidebar's Session; acting from another
              // Session's composer would open the wrong conversation's draft.
              if (!active() || sidebar.mounted.getSnapshot() !== sessionId) return
              sidebar.openTab(PUBLISH_KIND)
            },
          }), 'qingclaw-creator: publish hub row')
        })
      },
    })
    return () => { void attached.dispose() }
  }), 'qingclaw-creator: signed-in surfaces')
}
