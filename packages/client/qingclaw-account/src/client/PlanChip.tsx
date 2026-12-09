/** Plan chip in the New Session options row: current tier and its upgrade or renewal entry. */
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { QuotaState } from './quota-store.ts'
import { planView } from './plan-state.ts'
import css from './PlanChip.module.css'

/** Account facts and the pricing entry the chip reads. */
export interface PlanChipInjected {
  /** Shared account facts. */
  readonly hooks: { readonly account: HostObservable<QuotaState> }
  /** Show the deployment's pricing page. */
  readonly openPricing: () => void
}

type PlanChipProps = PropsRuntime<'conversation.hero.options'>
  & PropsLocale<'qingclaw.account'>
  & InjectFace<PlanChipInjected>

/**
 * Show the account's plan tier beside the New Session controls. Free accounts
 * get the upgrade entry; a professional account counts down its last ten days;
 * a team account reads as a plain label because there is nothing to sell.
 * @param props - owner geometry, the account hook, the pricing entry and localized copy.
 * @returns the chip, or null while signed out or without a known plan.
 */
export function PlanChip({ useAccount, openPricing, t }: PlanChipProps) {
  const profile = useAccount(state => state.profile)
  const view = planView(profile, Date.now())
  if (view === undefined) return null
  if (view.phase === 'team') return <span className={`${css.chip} ${css.static}`}>{t('planTeam')}</span>
  const warn = view.phase === 'pro-expiring' || view.phase === 'pro-expired'
  const label = view.phase === 'free'
    ? t('planChipFree')
    : view.phase === 'pro'
      ? t('planPro')
      : view.phase === 'pro-expiring'
        ? t('planChipExpiring', { days: String(view.daysLeft) })
        : t('planChipExpired')
  return (
    <button
      type="button"
      className={warn ? `${css.chip} ${css.warn}` : css.chip}
      onClick={() => { openPricing() }}
    >
      {label}
    </button>
  )
}
