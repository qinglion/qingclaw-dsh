/** Decode advisory website pricing without changing inference or local estimates. */
import { z } from 'zod'
import type { LlmModelInfo } from '@deepseek-ai/dsh-llm'

const prices = z.object({ input: z.int().positive(), cache: z.int().nonnegative().nullable(), output: z.int().positive() })

const windowPattern = /^(?:[01]\d|2[0-3]):[0-5]\d-(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/

function validWindows(days: number[], windows: string[]): boolean {
  let previousEnd = '00:00'
  let fullDay = true
  for (const window of windows) {
    const start = window.slice(0, 5)
    const end = window.slice(6)
    if (start < previousEnd || start >= end) return false
    if (start !== previousEnd) fullDay = false
    previousEnd = end
  }
  return days.length < 7 || !fullDay || previousEnd !== '24:00'
}

const timeOfUse = z.object({
  schedule: z.literal('time_of_use_v1'),
  peak_days: z.array(z.int().min(1).max(7)).min(1).max(7)
    .refine(days => days.every((day, i) => day > (days[i - 1] ?? 0))),
  peak_windows: z.array(z.string().regex(windowPattern)).min(1).max(8),
  exclude_holidays: z.boolean(),
})

// Only the legacy wire format omits its calendar. New schedules carry their own hours.
const legacyHours = {
  peak_days: [1, 2, 3, 4, 5],
  peak_windows: ['09:00-12:00', '14:00-18:00'],
  exclude_holidays: true,
}

const quoteFields = {
  period: z.enum(['peak', 'off_peak']),
  server_time: z.iso.datetime({ offset: true }),
  next_change_at: z.iso.datetime({ offset: true }),
  peak_rate: z.number().positive(),
  off_peak_rate: z.number().positive(),
  peak: prices,
  off_peak: prices,
}
const schedule = z.discriminatedUnion('schedule', [
  timeOfUse.extend(quoteFields),
  z.object({ schedule: z.literal('deepseek_cn_v1'), ...quoteFields }),
])

/**
 * Legacy catalogs own their multiple. A malformed time-limited quote cannot become a permanent rate.
 * @param value - raw pricing metadata of one website model.
 * @param rate - the catalog's advertised multiple.
 * @param requestedAt - Host request start in epoch milliseconds.
 * @returns the comparable multiple and current quote, when advertised consistently.
 */
export function listedPricing(value: unknown, rate: number | undefined, requestedAt: number): Pick<LlmModelInfo, 'pricing' | 'rate'> {
  if (value === undefined) return rate === undefined ? {} : { rate }
  const parsed = schedule.safeParse(value)
  if (!parsed.success) return {}
  const quote = parsed.data
  const { peak, off_peak: off } = quote
  const current = quote[quote.period]
  const remaining = Date.parse(quote.next_change_at) - Date.parse(quote.server_time)
  if (!Number.isFinite(remaining) || remaining <= 0 || rate !== current.input / 2000
    || quote.peak_rate !== peak.input / 2000 || quote.off_peak_rate !== off.input / 2000
    || off.input > peak.input || off.output > peak.output
    || (off.cache === null) !== (peak.cache === null)
    || (off.cache !== null && peak.cache !== null && off.cache > peak.cache)
    || (off.input === peak.input && off.output === peak.output && off.cache === peak.cache)) return {}
  const halfPrice = off.input * 2 === peak.input && off.output * 2 === peak.output
    && off.cache !== null && off.cache * 2 === peak.cache
  if (quote.schedule === 'deepseek_cn_v1' && !halfPrice) return {}
  const hours = quote.schedule === 'deepseek_cn_v1' ? legacyHours : quote
  if (!validWindows(hours.peak_days, hours.peak_windows)) return {}
  // Relative server time keeps the transition independent of the machine's time zone and clock offset.
  return {
    rate,
    pricing: {
      schedule: quote.schedule, period: quote.period, validUntil: requestedAt + remaining, ...current,
      peakDays: [...hours.peak_days], peakWindows: [...hours.peak_windows],
      excludeHolidays: hours.exclude_holidays, halfPrice,
    },
  }
}
