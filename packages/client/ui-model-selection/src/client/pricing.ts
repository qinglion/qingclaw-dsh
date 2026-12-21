/** Time-limited catalog rates shared by the menu and the model-switch notice. */
import type { ModelCatalogModel } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'

type Quote = NonNullable<ModelCatalogModel['pricing']>
type Translate = PropsLocale<'model'>['t']

/**
 * Hide a scheduled multiple as soon as its quote expires, even if the catalog has not refreshed.
 * @param model - model in the most recent catalog.
 * @param now - time of the comparison, in epoch milliseconds.
 * @returns the advertised rate unless its quoted period has ended.
 */
export function displayedRate(model: ModelCatalogModel | undefined, now: number): number | undefined {
  if (model?.pricing && now >= model.pricing.validUntil) return undefined
  return model?.rate
}

/**
 * Preserve extra precision for small multiples that would otherwise round to zero.
 * @param rate - relative input cost.
 * @returns the shared menu and notice value. Small catalog prices can be as low as 0.0005×.
 */
export function rateValue(rate: number): string {
  const rounded = rate.toFixed(2)
  if (rate <= 0 || rate >= 0.1 || Number(rounded) === rate) return rounded
  const precise = Number(rate.toFixed(4))
  if (precise === 0) return String(rate)
  return precise === Number(rounded) ? rounded : String(precise)
}

/**
 * Show the current period's prices and omit the cache price when the provider quotes no separate rate.
 * @param quote - a validated, unexpired website quote.
 * @param t - menu translator.
 * @returns the label for the current period and its available unit prices.
 */
export function priceDetails(quote: Quote, t: Translate): { label: string; units: string } {
  const { input, cache, output } = quote
  return {
    label: t(quote.period === 'peak' ? 'rate.peak' : 'rate.offPeak'),
    units: cache === null
      ? t('rate.unitUncached', { input, output })
      : t('rate.unit', { input, cache, output }),
  }
}
