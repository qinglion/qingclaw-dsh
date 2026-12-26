/** Settings integration for the adapter row and each additional provider row. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'

/**
 * The Models page renders provider settings, so the row needs no separate page.
 * @param ctx - context of the row whose settings are on the Models page.
 */
export function configureProviderSettings(ctx: Context): void {
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
}
