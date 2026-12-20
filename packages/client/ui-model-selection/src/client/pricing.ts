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

const dayKeys = ['rate.mon', 'rate.tue', 'rate.wed', 'rate.thu', 'rate.fri', 'rate.sat', 'rate.sun'] as const

function peakDays(days: readonly number[], t: Translate): string {
  const labels: string[] = []
  let start = ''
  for (const [index, key] of dayKeys.entries()) {
    const day = index + 1
    if (!days.includes(day)) continue
    if (days.includes(day + 1)) {
      if (!start) start = t(key)
      continue
    }
    const end = t(key)
    labels.push(start ? t('rate.range', { from: start, to: end }) : end)
    start = ''
  }
  return labels.join(t('rate.separator'))
}

/**
 * Show the current period's prices and omit the cache price when the provider quotes no separate rate.
 * @param quote - a validated, unexpired website quote.
 * @param t - menu translator.
 * @returns the label for the current period and its available unit prices.
 */
export function priceDetails(quote: Quote, t: Translate): { label: string; units: string } {
  const { input, cache, output } = quote
  const offPeak = quote.halfPrice ? 'rate.halfPrice' : 'rate.offPeak'
  return {
    label: t(quote.period === 'peak' ? 'rate.peak' : offPeak),
    units: cache === null
      ? t('rate.unitUncached', { input, output })
      : t('rate.unit', { input, cache, output }),
  }
}

/**
 * Name the affected models unless the same schedule applies to every visible model.
 * @param models - visible account models, including any fixed-rate rows.
 * @param now - time of the current render.
 * @param t - menu translator.
 * @returns one note per distinct calendar and discount, scoped to the applicable models.
 */
export function scheduleNotes(models: readonly ModelCatalogModel[], now: number, t: Translate): string[] {
  const groups = new Map<string, string[]>()
  for (const model of models) {
    const quote = model.pricing
    if (!quote || displayedRate(model, now) === undefined) continue
    const note = t('rate.schedule', {
      days: peakDays(quote.peakDays, t),
      windows: quote.peakWindows.map(window => window.replace('-', '–')).join(t('rate.separator')),
      holidays: quote.excludeHolidays ? t('rate.holidays') : '',
      other: t(quote.halfPrice ? 'rate.otherHalf' : 'rate.other'),
    })
    const names = groups.get(note)
    if (names) names.push(model.name)
    else groups.set(note, [model.name])
  }
  return Array.from(groups, ([note, names]) => names.length === models.length
    ? note
    : t('rate.models', { names: names.join(t('rate.separator')), note }))
}
