/** Browser half of the QingClaw entitlement gate: the upgrade prompt for a lapsed enable attempt. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@qinglion/dsh-client-ui-qingclaw-platform/client'
import type {} from '@qinglion/dsh-qingclaw-workbench/remote'
import type {} from '../events.ts'
import { UpgradeDialog } from './UpgradeDialog.tsx'
import { de, en, es, fr, ja, pt, ru, zh } from './locales.ts'
import { createUpgradeSource } from './upgrade-source.ts'

/** Services the prompt needs. */
export const inject = ['slots', 'locale', 'remote']

/**
 * Register dictionaries and the upgrade prompt overlay.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register('qingclaw.entitlement', { zh, en, ja, es, fr, de, ru, pt }), 'qingclaw-entitlement: dictionaries')
  const source = createUpgradeSource()

  const dismiss = (): void => {
    source.dismiss()
  }

  const openUpgrade = (): void => {
    source.dismiss()
    const platform = ctx.get('qingclawPlatform')
    if (platform !== undefined) platform.open('pricing')
    else window.open('https://qingclaw.com/#pricing', '_blank', 'noopener')
  }
  ctx.effect(() => ctx.remote.$on('qingclaw-entitlement/upgrade-required', (request) => {
    source.show(request)
  }), 'qingclaw-entitlement: upgrade requests')
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'qingclaw-entitlement.upgrade', locale: 'qingclaw.entitlement',
    inject: () => ({ hooks: { request: source.request }, dismiss, openUpgrade }),
  }, UpgradeDialog))
}
