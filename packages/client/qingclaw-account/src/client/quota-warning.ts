/** Credit state that owns the composer's single warning bar. */
import type { AccountProfile } from '@deepseek-ai/dsh-deepseek-account/types'

type QuotaProfile = Pick<AccountProfile, 'quotaRemaining' | 'quotaHeld'>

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

/**
 * Only a known exhausted balance can trigger a recharge prompt.
 * @param profile - signed-in profile, or undefined while signed out.
 * @returns whether the known balance including reservations has run out.
 */
export function creditsExhausted(profile: QuotaProfile | undefined): boolean {
  if (profile?.quotaRemaining == null) return false
  return (reservedBalance(profile)?.balance ?? profile.quotaRemaining) <= 0
}
