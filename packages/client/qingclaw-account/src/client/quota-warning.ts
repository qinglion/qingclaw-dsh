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
  return { available, held, balance: available + held }
}

type QuotaWarning = { kind: 'empty' } | { kind: 'low'; balance: number }

/**
 * Compare the balance including holds with the grant since the last top-up.
 * @param profile - signed-in profile, or undefined while signed out.
 * @returns the composer warning, if any. A temporary hold alone never calls for a top-up.
 */
export function quotaWarning(profile: QuotaProfile | undefined): QuotaWarning | undefined {
  if (profile?.quotaRemaining == null) return undefined
  const balance = reservedBalance(profile)?.balance ?? profile.quotaRemaining
  if (balance <= 0) return { kind: 'empty' }
  if (profile.quotaRemaining <= 0 || profile.quotaTotal == null || profile.quotaTotal <= 0) return undefined
  // Compare in microcredits so adding a hold cannot round an exact 5% balance above the threshold.
  if (Math.round(balance * 1_000_000) * 20 > Math.round(profile.quotaTotal * 1_000_000)) return undefined
  return { kind: 'low', balance }
}
