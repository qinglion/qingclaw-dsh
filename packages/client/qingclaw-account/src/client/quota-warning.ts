/** Credit state that owns the composer's single warning bar. */
import type { AccountProfile } from '@deepseek-ai/dsh-deepseek-account/types'

/** Why the credit bar shows, if it does. */
export type QuotaWarning = 'empty' | 'low'

/**
 * Decide whether the credit bar claims the composer notice this moment.
 * @param profile - signed-in profile, or undefined while signed out.
 * @returns the warning kind, or undefined when the balance is fine or unknown.
 */
export function quotaWarning(
  profile: Pick<AccountProfile, 'quotaRemaining' | 'quotaTotal'> | undefined,
): QuotaWarning | undefined {
  const remaining = profile?.quotaRemaining
  if (remaining == null) return undefined
  if (remaining <= 0) return 'empty'
  const total = profile?.quotaTotal
  return total != null && total > 0 && remaining <= total * 0.05 ? 'low' : undefined
}
