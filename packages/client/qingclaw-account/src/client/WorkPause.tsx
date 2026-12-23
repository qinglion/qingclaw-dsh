import { useState } from 'react'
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
  // A cached profile may predate this refusal. Only a hold followed by an
  // explicit release on the same grant supports a manual retry suggestion.
  const [heldGeneration, setHeldGeneration] = useState<number>()
  if (waiting && (profile?.quotaHeld ?? 0) > 0 && heldGeneration !== generation) setHeldGeneration(generation)
  let guidance = advice
  if (code !== 'OUTPUT_LIMIT' && profile?.quotaRemaining != null) {
    const released = heldGeneration === generation && profile.quotaHeld === 0
    if (waiting && released) {
      waiting = false
      guidance = t(profile.quotaRemaining > 0 ? 'pauseResume' : 'quotaBannerEmpty')
    } else if (!waiting && profile.quotaRemaining > 0) {
      guidance = t('pauseResume')
    } else if (!waiting && (reservedBalance(profile)?.balance ?? 0) > 0) {
      waiting = true
      guidance = t('pauseReserved')
    }
  }
  const interactive = resumeTurn !== undefined && account.signedIn
  const title = interactive ? t('resumeTitle') : t(waiting ? 'pauseWaiting' : 'pauseTitle')
  return <section className={css.card} role="status">
    <strong className={css.title}>{title}</strong>
    {interactive
      ? <ResumeActions key={`${generation}/${sessionId}/${resumeTurn}`} sessionId={sessionId} turn={resumeTurn}
        controls={controls} waiting={waiting} account={account} t={t} />
      : <span className={css.advice}>{guidance}</span>}
  </section>
}
