/** OpenClacky's contribution to the Models settings page. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-models/client'
import { TopUpButton } from './TopUpButton.tsx'

const NS = 'openclacky.billing'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { 'openclacky.billing': 'topUp' }
}

/** Services used to register the provider card action and its translations. */
export const inject = ['slots', 'locale']

/**
 * Add the billing shortcut to the built-in provider's settings card.
 * @param ctx - client context supplying slots and translations.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, {
    en: { topUp: 'Top up' },
    zh: { topUp: '充值' },
    ja: { topUp: 'チャージ' },
    es: { topUp: 'Recargar' },
    fr: { topUp: 'Recharger' },
    de: { topUp: 'Aufladen' },
    ru: { topUp: 'Пополнить' },
    pt: { topUp: 'Recarregar' },
  }), 'openclacky: billing shortcut translations')
  ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
    name: 'settings.models.provider-card', key: 'llm-openclacky', locale: NS,
  }, TopUpButton))
}
