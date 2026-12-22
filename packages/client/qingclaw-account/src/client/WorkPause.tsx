import { useState } from 'react'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TurnPauseOwnerProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { QuotaState } from './quota-store.ts'
import { reservedBalance } from './quota-warning.ts'
import css from './WorkPause.module.css'

/** Current balance for a pause that may predate a credit release or top-up. */
export interface WorkPauseInjected {
  readonly hooks: { readonly account: HostObservable<QuotaState> }
}

type WorkPauseProps = PropsRuntime<'conversation.chat.turn-pause'>
  & { matched: TurnPauseOwnerProps }
  & PropsLocale<'qingclaw.account'>
  & InjectFace<WorkPauseInjected>

/**
 * @param props - confirmed work from this turn, current account credits and the session's file opener.
 * @returns a local progress summary without requesting another model response.
 */
export function WorkPause({ matched, t, useAccount }: WorkPauseProps) {
  const { code, advice, progress, openFile } = matched
  const { completed, total, lastDone, next, files, fileCount, readCount, latestSources, hasReply, tools } = progress
  const { profile, generation } = useAccount(state => state)
  let waiting = code === 'ACCOUNT_QUOTA_HELD'
  // A cached profile may predate this refusal. Only a hold followed by an
  // explicit release on the same grant supports a manual retry suggestion.
  const [heldGeneration, setHeldGeneration] = useState<number>()
  if (waiting && (profile?.quotaHeld ?? 0) > 0 && heldGeneration !== generation) setHeldGeneration(generation)
  let guidance = advice
  if (profile?.quotaRemaining != null) {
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
  const hasDetails = total > 0 || fileCount > 0 || readCount > 0 || latestSources !== undefined || hasReply
  return <section className={css.card} role="status">
    <strong>{t(waiting ? 'pauseWaiting' : 'pauseTitle')}</strong>
    {total > 0 && <span>{t('pauseProgress', { done: completed, total })}</span>}
    {lastDone && <div><span className={css.label}>{t('pauseDone')}</span>{lastDone}</div>}
    {next && <div><span className={css.label}>{t('pauseNext')}</span>{next}</div>}
    {fileCount > 0 && <div>
      {t('pauseFiles', { count: fileCount })}
      <div className={css.files} role="group" aria-label={t('pauseRecent')}>
        {files.map(path => <button type="button" key={path} className={css.file} title={path}
          onClick={() => { openFile(path) }}>{path.split(/[\\/]/).at(-1)}</button>)}
      </div>
    </div>}
    {readCount > 0 && <div>{t('pauseRead', { count: readCount })}</div>}
    {latestSources !== undefined && <div>{t('pauseSources', { count: latestSources })}</div>}
    {hasReply && total === 0 && fileCount === 0 && <div>{t('pauseReply')}</div>}
    {tools > 0 && !hasDetails && <div>{t('pauseTools', { count: tools })}</div>}
    <span className={css.advice}>{guidance}</span>
  </section>
}
