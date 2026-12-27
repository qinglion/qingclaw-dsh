/** The latest pause owns an explicit choice. Reading the balance never starts paid work. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, SessionIdOf } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { checkQuota } from './quota-status.ts'
import type { continueWork } from './continue-work.ts'
import type { QuotaState } from './quota-store.ts'
import { accountBalance, quotaWarning } from './quota-warning.ts'
import css from './ResumeActions.module.css'

/** Actions bound to the current account by the plugin. */
export interface ResumeControls {
  readonly openTopUp: () => void
  readonly refresh: () => Promise<QuotaState>
  readonly checkQuota: typeof checkQuota
  readonly resume: typeof continueWork
  readonly showPause: (session: SessionIdOf) => () => void
}

type Props = PropsLocale<'qingclaw.account'> & {
  sessionId: SessionIdOf
  turn: number
  account: QuotaState
  waiting: boolean
  controls: ResumeControls
}

type Balance = 'ready' | 'waiting' | 'empty' | 'unknown' | 'unverified-conflict'
type Decision = { kind: Balance; account: QuotaState; checkedTopUp?: boolean } | { kind: 'accepted' | 'stale' | 'unavailable' }
type Action = 'checking' | 'sending'

function availability({ profile }: QuotaState, requireRelease = false): Balance {
  if (requireRelease && profile?.quotaHeld !== 0) return 'waiting'
  const total = accountBalance(profile)
  if (total === undefined || profile?.quotaRemaining == null) {
    return (profile?.quotaHeld ?? 0) > 0 ? 'waiting' : 'unknown'
  }
  if (total <= 0) return 'empty'
  return profile.quotaRemaining > 0 ? 'ready' : 'waiting'
}

function guidance(balance: Balance, account: QuotaState, low: boolean) {
  if (balance === 'empty') return (accountBalance(account.profile) ?? 0) < 0 ? 'resumeDebt' : 'resumeEmpty'
  if (balance === 'waiting') return 'resumeWaiting'
  if (balance === 'unknown' || balance === 'unverified-conflict') return 'resumeCheckFailed'
  return low ? 'resumeLow' : 'resumeHint'
}

/**
 * @param props - the paused turn and the current grant. The parent keys this component by both.
 * @returns A balance check, a top-up link or one deliberate continuation, as the account allows.
 */
export function ResumeActions({ sessionId, turn, waiting, account, controls, t }: Props) {
  const [decision, setDecision] = useState<Decision>()
  const [pending, setPending] = useState<Action>()
  const current = useRef<AbortController | undefined>(undefined)
  useEffect(() => controls.showPause(sessionId), [controls, sessionId])
  useEffect(() => () => { current.current?.abort() }, [])
  const confirmed = decision && 'account' in decision && decision.account === account ? decision.kind : undefined
  const conflicted = decision?.kind === 'waiting' || decision?.kind === 'unverified-conflict'
    || (waiting && decision === undefined)
  const balance = confirmed ?? (conflicted ? 'waiting' : availability(account))
  const uncertain = decision?.kind === 'unavailable'
  const empty = !uncertain && balance === 'empty'
  const run = useCallback(async (action: Action) => {
    if (current.current) return
    const request = new AbortController()
    current.current = request
    setPending(action)
    try {
      if (action === 'checking') {
        const [next, status] = await Promise.all([
          controls.refresh().catch(() => account),
          controls.checkQuota(request.signal).catch(() => 'unavailable' as const),
        ])
        if (request.signal.aborted || next.generation !== account.generation) return
        // Once the gateway reports contention, profile refreshes and failed
        // probes cannot clear it. Require an explicit ready or empty receipt.
        const fallback = next === account ? 'unknown' : availability(next, conflicted)
        const verified = conflicted && fallback !== 'waiting' ? 'unverified-conflict' : fallback
        const kind = status === 'unavailable' ? verified : status
        setDecision({ kind, account: next, checkedTopUp: empty })
      } else {
        const kind = await controls.resume(sessionId, turn, request.signal)
        if (request.signal.aborted) return
        setDecision(kind === 'waiting' || kind === 'empty' ? { kind, account } : { kind })
      }
    } catch {
      if (request.signal.aborted) return
      if (action === 'checking') setDecision({ kind: conflicted ? 'unverified-conflict' : 'unknown', account })
      else setDecision({ kind: 'unavailable' })
    } finally {
      current.current = undefined
      if (!request.signal.aborted) setPending(undefined)
    }
  }, [account, conflicted, controls, empty, sessionId, turn])
  const submit = useCallback(() => { void run('sending') }, [run])
  const refresh = useCallback(() => { void run('checking') }, [run])
  if (decision?.kind === 'accepted') return <span>{t('resumeAccepted')}</span>
  if (decision?.kind === 'stale') return <span>{t('resumeStale')}</span>
  const busy = pending !== undefined
  const ready = balance === 'ready' && !uncertain
  const low = ready && quotaWarning(account.profile)?.kind === 'low'
  // Keep the buttons in place while emphasizing another check over paying twice.
  const checked = empty && decision?.kind === 'empty' && decision.checkedTopUp
  const offerTopUp = empty && !checked
  const hintOverride = uncertain ? 'resumeUnconfirmed' : undefined
  const hint = hintOverride ?? (checked ? 'resumeStillEmpty' : guidance(balance, account, low))
  const sendLabel = t(low ? 'resumeUseBalance' : 'resumeAction')
  const checkLabel = t(offerTopUp ? 'resumeAfterTopUp' : 'resumeCheck')
  return <>
    <span>{t(hint)}</span>
    <div className={css.actions} aria-busy={busy}>
      {ready && <Button variant="primary" disabled={busy} onClick={submit}>
        {pending === 'sending' ? t('resumeSending') : sendLabel}
      </Button>}
      {(low || empty) && <Button variant={offerTopUp ? 'primary' : 'outline'} disabled={busy} onClick={controls.openTopUp}>
        {t('topUp')}
      </Button>}
      {!ready && <Button variant={offerTopUp ? 'outline' : 'primary'} disabled={busy} onClick={refresh}>
        {pending === 'checking' ? t('resumeChecking') : checkLabel}
      </Button>}
    </div>
  </>
}
