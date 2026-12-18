/** Credit state that owns the composer's single warning bar. */
import type { AccountProfile } from '@deepseek-ai/dsh-deepseek-account/types'

type QuotaProfile = Pick<AccountProfile, 'quotaRemaining' | 'quotaTotal' | 'quotaHeld'>

/**
 * Combine available credits and active reservations from the same snapshot.
 * @param profile - a single account snapshot from the website.
 * @returns the balance including running tasks, only while credits are reserved.
 */
export function reservedBalance(profile: QuotaProfile): { available: number; held: number; balance: number } | undefined {
  const { quotaHeld: held, quotaRemaining: available } = profile
  if (held == null || held <= 0 || available == null) return undefined
  return { available, held, balance: available + held }
}

/** Why the credit bar shows, if it does. */
export type QuotaWarning = 'empty' | 'low'

/**
 * Decide whether the credit bar claims the composer notice this moment.
 * @param profile - signed-in profile, or undefined while signed out.
 * @returns the warning kind, or undefined when the balance is fine or unknown.
 */
export function quotaWarning(
  profile: QuotaProfile | undefined,
): QuotaWarning | undefined {
  if (profile?.quotaRemaining == null) return undefined
  const remaining = profile.quotaRemaining
  const reserved = reservedBalance(profile)
  if (reserved && reserved.balance > 0) return undefined
  if (remaining <= 0) return 'empty'
  const total = profile.quotaTotal
  return total != null && total > 0 && remaining <= total * 0.05 ? 'low' : undefined
}
