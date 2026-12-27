/** Credit banner beside the composer, mounted from the conversation input dock. */
import { useEffect } from 'react'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime, SessionIdOf } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { QuotaState } from './quota-store.ts'
import { formatCredits } from './formatCredits.ts'
import { quotaWarning } from './quota-warning.ts'
import css from './AccountNotice.module.css'

/** Account facts the banner reads; every value arrives through the injected hook. */
export interface AccountQuotaBannerInjected {
  /** Shared quota facts. */
  readonly hooks: {
    readonly account: HostObservable<QuotaState>
    readonly pauses: HostObservable<ReadonlyMap<SessionIdOf, number>>
  }
  /** Show the deployment's top-up page. */
  readonly openTopUp: () => void
}

type AccountQuotaBannerProps = PropsRuntime<'conversation.input.dock'>
  & PropsLocale<'qingclaw.account'>
  & InjectFace<AccountQuotaBannerInjected>

/**
 * Refresh the banner when a turn fails for lack of account credit.
 * @param props - dismissal for the matched notice and the account's balance refresh.
 * @returns no overlay; the conversation displays the turn failure.
 */
export function AccountQuotaNotice({ matched: dismiss, refresh }: { matched: () => void; refresh: () => Promise<void> }) {
  useEffect(() => {
    void refresh()
    dismiss()
  }, [dismiss, refresh])
  return null
}

/**
 * Offer an optional top-up at 5% or below and distinguish an exhausted balance.
 * @param props - composer geometry, quota hook and localized copy.
 * @returns the banner, or null while no credit warning applies.
 */
export function AccountQuotaBanner({ sessionId, useAccount, usePauses, openTopUp, t }: AccountQuotaBannerProps) {
  const profile = useAccount(state => state.profile)
  const covered = usePauses(sessions => sessions.has(sessionId))
  const warning = quotaWarning(profile)
  if (covered || !warning) return null
  let text: string
  if (warning.kind === 'empty') text = t('quotaBannerEmpty')
  else if (warning.balance < 0.5) text = t('quotaBannerAlmostEmpty')
  else text = t('quotaBannerLow', { remaining: formatCredits(warning.balance) })
  return <div className={css.bar} role="status">
    <span className={css.quotaText}>{text}</span>
    <button type="button" className={css.action} onClick={() => { openTopUp() }}>
      {t('quotaBannerAction')}
    </button>
  </div>
}
