/** Credit details in the account page and the sidebar menu. */
import type { AccountProfile } from '@deepseek-ai/dsh-deepseek-account/types'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { formatBalance, heldCredits } from './formatCredits.ts'
import { accountBalance } from './quota-warning.ts'

type MetricsProps = Pick<PropsLocale<'qingclaw.account'>, 't'> & { profile: AccountProfile }

/**
 * @param props - the current account profile and localized labels.
 * @returns the current balance, with its available and reserved amounts during a hold.
 */
export function QuotaMetrics({ profile, t }: MetricsProps) {
  const unknown = t('quotaUnknown')
  const balance = accountBalance(profile)
  const held = heldCredits(profile.quotaHeld)
  return <>
    <div><dt>{t('quotaBalance')}</dt><dd>{balance === undefined ? unknown : formatBalance(balance)}</dd></div>
    {held && profile.quotaRemaining != null && <div>
      <dt>{t('quotaRemaining')}</dt><dd>{formatBalance(Math.max(0, profile.quotaRemaining))}</dd>
    </div>}
    {held && <div><dt>{t('quotaHeld')}</dt><dd>{held}</dd></div>}
  </>
}
