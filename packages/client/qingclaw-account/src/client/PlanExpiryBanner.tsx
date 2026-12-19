/** Licence notice beside the composer: the professional period is ending or over. */
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { QuotaState } from './quota-store.ts'
import { planView } from './plan-state.ts'
import { quotaWarning } from './quota-warning.ts'
import css from './AccountNotice.module.css'

/** Account facts and the pricing entry the notice reads. */
export interface PlanExpiryBannerInjected {
  /** Shared account facts. */
  readonly hooks: { readonly account: HostObservable<QuotaState> }
  /** Show the deployment's pricing page. */
  readonly openPricing: () => void
}

type PlanExpiryBannerProps = PropsRuntime<'conversation.input.dock'>
  & PropsLocale<'qingclaw.account'>
  & InjectFace<PlanExpiryBannerInjected>

/**
 * Warn that the professional period is about to end or already ended. The
 * credit warning owns the same slot, so this notice yields while that one
 * shows and the composer never stacks two bars.
 * @param props - input-zone geometry, the account hook, the pricing entry and localized copy.
 * @returns the notice, or null while the term is healthy or the credit bar is up.
 */
export function PlanExpiryBanner({ useAccount, openPricing, t }: PlanExpiryBannerProps) {
  const profile = useAccount(state => state.profile)
  const view = planView(profile, Date.now())
  if (view === undefined) return null
  if (view.phase !== 'pro-expiring' && view.phase !== 'pro-expired') return null
  if (quotaWarning(profile) !== undefined) return null
  const text = view.phase === 'pro-expiring'
    ? t('planBannerExpiring', { days: String(view.daysLeft) })
    : t('planBannerExpired')
  return (
    <div className={css.bar} role="status">
      <span className={css.text}>{text}</span>
      <button type="button" className={css.action} onClick={() => { openPricing() }}>{t('planBannerAction')}</button>
    </div>
  )
}
