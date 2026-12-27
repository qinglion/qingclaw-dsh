import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { OutputPauseOwnerProps, TurnPauseOwnerProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { QuotaState } from './quota-store.ts'
import { reservedBalance } from './quota-warning.ts'
import { ResumeActions, type ResumeControls } from './ResumeActions.tsx'
import css from './WorkPause.module.css'

/** Current balance for a pause that may predate a credit release or top-up. */
export interface WorkPauseInjected {
  readonly controls: ResumeControls
  readonly hooks: { readonly account: HostObservable<QuotaState> }
}

type WorkPauseProps = PropsRuntime<'conversation.chat.turn-pause' | 'conversation.chat.output-pause'>
  & { matched: TurnPauseOwnerProps | OutputPauseOwnerProps }
  & PropsLocale<'qingclaw.account'>
  & InjectFace<WorkPauseInjected>

/**
 * @param props - paused turn and current account credits.
 * @returns a short notice and the actions available for this turn.
 */
export function WorkPause({ sessionId, matched, t, useAccount, controls }: WorkPauseProps) {
  const { code, advice, resumeTurn } = matched
  const account = useAccount(state => state)
  const { profile, generation } = account
  let waiting = code === 'ACCOUNT_QUOTA_HELD'
  // A zero hold cannot prove that a competing charge has settled.
  // Only ResumeActions can check this conflict for the current writable turn.
  let guidance = advice
  if (code === 'ACCOUNT_QUOTA' && profile?.quotaRemaining != null) {
    if (profile.quotaRemaining > 0) {
      guidance = t('pauseResume')
    } else if ((reservedBalance(profile)?.balance ?? 0) > 0) {
      waiting = true
      guidance = t('pauseReserved')
    }
  }
  const interactive = resumeTurn !== undefined && account.signedIn
  const pauseTitle = t(waiting ? 'pauseWaiting' : 'pauseTitle')
  const title = interactive ? t('resumeTitle') : pauseTitle
  return <section className={css.card} role="status">
    <strong className={css.title}>{title}</strong>
    {interactive
      ? <ResumeActions key={`${generation}/${sessionId}/${resumeTurn}`} sessionId={sessionId} turn={resumeTurn}
        controls={controls} waiting={waiting} account={account} t={t} />
      : <span className={css.advice}>{guidance}</span>}
  </section>
}
