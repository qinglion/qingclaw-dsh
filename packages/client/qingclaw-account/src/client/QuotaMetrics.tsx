/** Credit details in the account page and the sidebar menu. */
import type { AccountProfile } from '@deepseek-ai/dsh-deepseek-account/types'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { formatCredits } from './formatCredits.ts'
import { reservedBalance } from './quota-warning.ts'

type MetricsProps = Pick<PropsLocale<'qingclaw.account'>, 't'> & { profile: AccountProfile }

function amount(credits: number): string {
  return credits.toLocaleString(undefined, { maximumFractionDigits: 6 })
}

/**
 * @param props - the current account profile and localized labels.
 * @returns credit rows for one snapshot, keeping the recharge total distinct from this balance.
 */
export function QuotaMetrics({ profile, t }: MetricsProps) {
  const reserved = reservedBalance(profile)
  if (reserved) return <>
    <div><dt>{t('quotaRemaining')}</dt><dd>{amount(reserved.available)}</dd></div>
    <div><dt>{t('quotaHeld')}</dt><dd>{amount(reserved.held)}</dd></div>
    <div><dt>{t('quotaBalance')}</dt><dd>{amount(reserved.balance)}</dd></div>
  </>
  const unknown = t('quotaUnknown')
  return <>
    <div><dt>{t('quotaRemaining')}</dt><dd>{profile.quotaRemaining == null ? unknown : formatCredits(profile.quotaRemaining)}</dd></div>
    <div><dt>{t('quotaTotal')}</dt><dd>{profile.quotaTotal == null ? unknown : formatCredits(profile.quotaTotal)}</dd></div>
  </>
}
