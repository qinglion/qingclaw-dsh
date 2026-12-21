/** Credit details in the account page and the sidebar menu. */
import type { AccountProfile } from '@deepseek-ai/dsh-deepseek-account/types'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { formatCredits, heldCredits } from './formatCredits.ts'

type MetricsProps = Pick<PropsLocale<'qingclaw.account'>, 't'> & { profile: AccountProfile }

/**
 * @param props - the current account profile and localized labels.
 * @returns credit rows for one snapshot, keeping the recharge total distinct from this balance.
 */
export function QuotaMetrics({ profile, t }: MetricsProps) {
  const unknown = t('quotaUnknown')
  const held = heldCredits(profile.quotaHeld)
  return <>
    <div><dt>{t('quotaRemaining')}</dt><dd>{profile.quotaRemaining == null ? unknown : formatCredits(profile.quotaRemaining)}</dd></div>
    {held && <div><dt>{t('quotaHeld')}</dt><dd>{held}</dd></div>}
    <div><dt>{t('quotaTotal')}</dt><dd>{profile.quotaTotal == null ? unknown : formatCredits(profile.quotaTotal)}</dd></div>
  </>
}
