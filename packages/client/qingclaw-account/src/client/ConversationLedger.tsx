/** Gateway receipts at the conversation title and each completed turn. */
import { useCallback, useEffect, useState } from 'react'
import type { AccountLedger, LedgerSessionId } from '@deepseek-ai/dsh-deepseek-account/types'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { ledgerKey, type LedgerRows, type LedgerStore } from './ledger-store.ts'
import type { QuotaState } from './quota-store.ts'
import { credits, displayName } from './usage-format.ts'
import css from './ConversationLedger.module.css'

/** The two positions share the same signed-in reader and hosted account page. */
export interface LedgerInjected {
  readonly hooks: {
    readonly account: HostObservable<QuotaState>
    readonly receipts: HostObservable<LedgerRows>
  }
  readonly watch: LedgerStore['watch']
  readonly refreshLedger: LedgerStore['refresh']
  readonly openUsage: () => void
}

type EntryProps = InjectFace<LedgerInjected> & PropsLocale<'qingclaw.account'>
type Header = PropsRuntime<'conversation.session.header.actions'> & EntryProps
type Tail = PropsRuntime<'conversation.chat.turnTail'> & EntryProps

function UsageSummary({ ledger, title, t }: {
  ledger: AccountLedger
  title: boolean
  t: EntryProps['t']
}) {
  const total = title ? ledger.sessionMicro : ledger.turnMicro
  const models = title ? ledger.sessionModels : ledger.turnModels
  const pending = title ? ledger.pendingCount : ledger.turnPendingCount
  if (total === null) return <p className={css.scope}>{t(pending > 0 ? 'ledgerPending' : 'ledgerNone')}</p>
  return <div className={css.content}>
    <div className={css.summary}>
      <p className={css.total}>{credits(total, t)}</p>
      {!title && <p className={css.scope}>{t('ledgerTurnIncluded')}</p>}
      {pending > 0 && <p className={css.scope}>{t('ledgerPending')}</p>}
    </div>
    {models && models.length > 0 && total !== '0' && <ul className={css.groups}>
      {models.map(row => <li key={JSON.stringify([row.model, row.kind])} className={css.group}>
        <div className={css.row}>
          <span className={css.name}>
            <bdi>{displayName(row, t)}</bdi>
            <span className={css.count}>{t('ledgerCalls', { count: row.settledCount.toLocaleString() })}</span>
          </span>
          <span className={css.amount}>{credits(row.chargedMicro, t)}</span>
        </div>
        <div className={css.track} aria-hidden="true">
          <div className={css.share} style={{ width: `${Number(row.chargedMicro) / Number(total) * 100}%` }} />
        </div>
      </li>)}
    </ul>}
    {!models && total !== '0' && <p className={css.scope}>{t('ledgerMore')}</p>}
  </div>
}

type ReadProps = Omit<EntryProps, 'useAccount'> & {
  number: number
  sessionId: LedgerSessionId
  title: boolean
  automatic: boolean
}

function receiptLabels(props: ReadProps, ledger: AccountLedger | null | undefined): { label: string; conversation?: string } {
  const { t, title, automatic } = props
  const entry = t(title ? 'ledgerTitle' : 'ledgerViewTurn')
  if (!automatic || ledger === undefined) return { label: entry }
  if (!ledger) return { label: t('ledgerUnavailable') }
  const micro = title ? ledger.sessionMicro : ledger.turnMicro
  if (micro === null) return { label: entry }
  const amount = credits(micro, t)
  const label = `${t(title ? 'ledgerConversation' : 'ledgerCurrent')} ${amount}`
  if (title || props.number === 1 || ledger.sessionMicro === null) return { label }
  const total = credits(ledger.sessionMicro, t)
  if (amount === total) return { label }
  return { label, conversation: `${t('ledgerConversation')} ${total}` }
}

function LedgerButton(props: ReadProps) {
  const { watch, refreshLedger, useReceipts, sessionId, number, title, t, openUsage } = props
  const [scope, setScope] = useState<'turn' | 'conversation'>()
  const key = ledgerKey(sessionId, number)
  const ledger = useReceipts(rows => rows.get(key))
  // Historical turns read only when opened, never once per row on history replay.
  const active = props.automatic || scope !== undefined
  useEffect(() => {
    if (active) return watch(sessionId, number)
    return undefined
  }, [watch, active, sessionId, number])
  const refresh = useCallback(() => { refreshLedger(sessionId, number) }, [refreshLedger, sessionId, number])
  const close = useCallback(() => { setScope(undefined) }, [])
  const switchScope = useCallback(() => {
    setScope(current => current === 'conversation' ? 'turn' : 'conversation')
  }, [])
  const showAccount = useCallback(() => { close(); openUsage() }, [close, openUsage])
  function show() {
    setScope(title ? 'conversation' : 'turn')
    if (active) refresh()
  }
  const { label, conversation } = receiptLabels(props, ledger)
  const showConversation = scope === 'conversation'
  const dialogTitle = showConversation ? t('ledgerTitle') : t('ledgerTurnTitle', { turn: number })
  return <>
    <button type="button" className={title ? css.header : css.reply}
      aria-haspopup="dialog" title={title ? label : undefined} onClick={show}>
      <span>{label}</span>{' '}
      {conversation && <span>{conversation}</span>}{' '}
      {!title && props.automatic && ledger?.turnMicro != null && <span className={css.details}>{t('ledgerDetails')}</span>}
    </button>
    {scope && <Modal open title={dialogTitle} closeLabel={t('ledgerClose')} onClose={close}
      className={css.dialog ?? ''} contentClassName={css.scroll ?? ''}
      footer={<>
        <Button variant="outline" disabled={ledger === undefined} onClick={refresh}>{t('refresh')}</Button>
        <Button variant="primary" onClick={showAccount}>{t('ledgerAll')}</Button>
      </>}>
      {ledger === undefined && <p role="status" className={css.scope}>{t('mediaLoading')}</p>}
      {ledger === null && <p role="status" className={css.scope}>{t('ledgerRetry')}</p>}
      {ledger && <UsageSummary ledger={ledger} title={showConversation} t={t} />}
      {conversation && <Button size="sm" className={css.switchScope} onClick={switchScope}>
        {showConversation ? label : conversation}<span aria-hidden="true">›</span>
      </Button>}
      <details className={css.session}>
        <summary>{t('ledgerSession')}</summary>
        <span dir="ltr">{sessionId}</span>
      </details>
    </Modal>}
  </>
}

function useGrant(props: Header | Tail): number | undefined {
  const generation = props.useAccount(state => state.signedIn ? state.generation : undefined)
  const subtask = props.useSession(snapshot => snapshot.subagent !== null)
  if (subtask) return undefined
  return generation
}

/**
 * @param props - conversation title actions and account reader.
 * @returns the cumulative charge for the linked conversation.
 */
export function ConversationLedger(props: Header) {
  const grant = useGrant(props)
  const number = props.useChat(snapshot => snapshot.timeline.turnOrder.at(-1))
  const closed = props.useChat(snapshot => number !== undefined && snapshot.timeline.turns.get(number)?.status === 'closed')
  if (grant === undefined || !number) return null
  return <LedgerButton key={`${grant}/${props.sessionId}/${number}`} sessionId={props.sessionId}
    title automatic={closed} number={number} useReceipts={props.useReceipts} t={props.t}
    openUsage={props.openUsage} watch={props.watch} refreshLedger={props.refreshLedger} />
}

/**
 * @param props - completed turn's location and account reader.
 * @returns the latest turn's charge alongside a distinct conversation total, or a link for an older turn.
 */
export function TurnLedger(props: Tail) {
  const grant = useGrant(props)
  const number = props.turn.turn
  const latest = props.useChat(snapshot => snapshot.timeline.turnOrder.at(-1) === number)
  if (grant === undefined || !number || props.turn.status !== 'closed') return null
  return <LedgerButton key={`${grant}/${props.sessionId}/${number}`} sessionId={props.sessionId}
    title={false} automatic={latest} number={number} useReceipts={props.useReceipts} t={props.t}
    openUsage={props.openUsage} watch={props.watch} refreshLedger={props.refreshLedger} />
}
