/** Credit state that owns the composer's single warning bar. */
import type { AccountProfile } from '@deepseek-ai/dsh-deepseek-account/types'

type QuotaProfile = Pick<AccountProfile, 'quotaRemaining' | 'quotaHeld' | 'quotaTotal'>

/**
 * Combine available credits and active reservations from the same snapshot.
 * @param profile - a single account snapshot from the website.
 * @returns the balance including running tasks, only while credits are reserved.
 */
export function reservedBalance(profile: QuotaProfile): { available: number; held: number; balance: number } | undefined {
  const { quotaHeld: held, quotaRemaining: available } = profile
  if (held == null || held <= 0 || available == null) return undefined
  // The gateway uses signed millionths. Sum before presentation rounding or clamping.
  const balance = (Math.round(available * 1_000_000) + Math.round(held * 1_000_000)) / 1_000_000
  return { available, held, balance }
}

/**
 * Count reserved credits until the gateway settles the work.
 * @param profile - one website snapshot, including pending reservations when supported.
 * @returns The signed balance after settled usage. Missing available credit stays unknown.
 */
export function accountBalance(profile: QuotaProfile | undefined): number | undefined {
  if (profile?.quotaRemaining == null) return undefined
  return reservedBalance(profile)?.balance ?? profile.quotaRemaining
}

/**
 * Cap the percentage at 100% and display 0% when both the balance and baseline are zero.
 * @param balance - settled account balance, including credits reserved by running work.
 * @param total - credit baseline after the last top-up.
 * @returns The unrounded percentage, or undefined for missing or negative inputs or a positive balance with a zero baseline.
 */
export function balancePercent(balance: number | undefined, total: number | null | undefined): number | undefined {
  if (balance == null || balance < 0 || total == null || total < 0) return undefined
  if (total === 0) return balance === 0 ? 0 : undefined
  return Math.min(100, balance / total * 100)
}

type QuotaWarning = { kind: 'empty' } | { kind: 'low'; balance: number }

/**
 * Compare the balance including holds with the grant since the last top-up.
 * @param profile - signed-in profile, or undefined while signed out.
 * @returns the composer warning, if any. A temporary hold alone never calls for a top-up.
 */
export function quotaWarning(profile: QuotaProfile | undefined): QuotaWarning | undefined {
  const balance = accountBalance(profile)
  if (balance === undefined || profile?.quotaRemaining == null) return undefined
  if (balance <= 0) return { kind: 'empty' }
  if (profile.quotaRemaining <= 0 || profile.quotaTotal == null || profile.quotaTotal <= 0) return undefined
  // Compare in microcredits so adding a hold cannot round an exact 5% balance above the threshold.
  if (Math.round(balance * 1_000_000) * 20 > Math.round(profile.quotaTotal * 1_000_000)) return undefined
  return { kind: 'low', balance }
}
