/** Plan chip in the New Session options row: current tier and its upgrade or renewal entry. */
import {
  IconClockOutlineMedium, IconRightUpOutlineMedium, IconSparkleMedium, IconUsersOutlineMedium, IconWarningOutlineMedium,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { QuotaState } from './quota-store.ts'
import { planView, type PlanView } from './plan-state.ts'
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

function planContent(view: PlanView, t: PlanChipProps['t']) {
  switch (view.phase) {
    case 'free':
      return <>{t('planChipFree')}<IconRightUpOutlineMedium size={14} /></>
    case 'pro':
      return <><IconSparkleMedium size={16} />{t('planPro')}</>
    case 'team':
      return <><IconUsersOutlineMedium size={16} />{t('planTeam')}</>
    case 'pro-expiring':
      return <><IconClockOutlineMedium size={14} />{t('planChipExpiring', { days: String(view.daysLeft) })}</>
    case 'pro-expired':
      return <><IconWarningOutlineMedium size={14} />{t('planChipExpired')}</>
  }
}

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
  const content = planContent(view, t)
  if (view.phase === 'team') return <span className={css.chip} data-phase={view.phase}>{content}</span>
  return (
    <button type="button" className={css.chip} data-phase={view.phase} onClick={() => { openPricing() }}>
      {content}
    </button>
  )
}
