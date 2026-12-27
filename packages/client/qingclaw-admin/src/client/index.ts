import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-account/client'
import { createElement } from 'react'
import { IconSettingsOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { MobilePairingAction } from './MobilePairingAction.tsx'
import { AdminSection } from './AdminSection.tsx'
import { de, en, es, fr, ja, pt, ru, zh } from './locales.ts'

const NS = 'qingclaw.admin'
const PANEL = 'qingclaw-admin' as MainPanelId
export const inject = ['slots', 'locale', 'layout', 'remote', 'remote:account', 'accountUi']

/** Register the phone pairing control and the role-gated management panel. @param ctx - client plugin context. */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'qingclaw-admin: dictionaries')
  const t = ctx.locale.bind(NS)
  const desktop = (globalThis as typeof globalThis & { dshDesktop?: { mobilePairing?: { open(): Promise<void> } } }).dshDesktop
  const pairing = desktop?.mobilePairing
  if (pairing) {
    ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
      name: 'sidebar.footer.action', id: 'qingclaw-connect-phone', order: 20, locale: NS,
      inject: () => ({ openPairing: () => pairing.open() }),
    }, MobilePairingAction))
  }
  const { whenRole } = ctx.accountUi
  if (!whenRole) return
  ctx.effect(() => whenRole(['admin'], (userId) => {
    const attached = ctx.plugin({
      name: 'qingclaw-admin-account',
      apply(scope: Context) {
        scope.slots.inject('main', () => scope.slots.inject('sidebar.panellist', function* () {
          yield scope.slots.register({ name: 'main', key: PANEL, locale: NS, inject: () => ({ role: 'admin' as const, userId }) }, AdminSection)
          yield scope.slots.register({
            name: 'sidebar.panellist', id: PANEL, order: -18, label: () => t('admin'), locale: NS,
          }, ({ size }) => createElement(IconSettingsOutlineRegular, { size }))
        }))
      },
    })
    return () => { void attached.dispose() }
  }), 'qingclaw-admin: signed-in surfaces')
}
