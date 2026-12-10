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
 * Add the API key shortcut to the built-in provider's settings card.
 * @param ctx - client context supplying slots and translations.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, {
    en: { topUp: 'Get API key' },
    zh: { topUp: '获取 API Key' },
    ja: { topUp: 'API キーを取得' },
    es: { topUp: 'Obtener clave de API' },
    fr: { topUp: 'Obtenir une clé API' },
    de: { topUp: 'API-Schlüssel erhalten' },
    ru: { topUp: 'Получить ключ API' },
    pt: { topUp: 'Obter chave de API' },
  }), 'openclacky: API key shortcut translations')
  ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
    name: 'settings.models.provider-card', key: 'llm-openclacky', locale: NS,
  }, TopUpButton))
}
