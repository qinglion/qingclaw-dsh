/** Gateway receipts at the conversation title and each completed turn. */
import { useCallback, useEffect, useState } from 'react'
import type { AccountLedger, AccountLedgerModel, LedgerSessionId } from '@deepseek-ai/dsh-deepseek-account/types'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { ledgerKey, type LedgerRows, type LedgerStore } from './ledger-store.ts'
import type { QuotaState } from './quota-store.ts'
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
type Translate = EntryProps['t']

const modelNames = new Map([
  ['deepseek-flash', 'DeepSeek Flash'], ['qwen3.8-flash', 'Qwen3.8 Flash'],
  ['qwen4-max', 'Qwen4 Max'], ['kimi-k3.1-pro', 'Kimi K3.1 Pro'], ['qwen-image-3.0', 'Qwen Image 3.0'],
])

function displayName(row: AccountLedgerModel, t: Translate): string {
  switch (row.model) {
    case 'tool:search': return t('ledgerSearch')
    case 'tool:ocr': return t('ledgerOcr')
    case 'tool:fetch': return t('ledgerFetch')
    case 'tool:asr': return t('ledgerTranscribe')
    default: return modelNames.get(row.model) ?? (row.model || t('ledgerOther'))
  }
}

// Format validated decimal digits directly. Converting a full balance to
// Number would lose precision above 2^53 millionths.
const amountFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 })

function credits(digits: string, t: Translate): string {
  const padded = digits.padStart(7, '0')
  const decimal = `${padded.slice(0, -6)}.${padded.slice(-6)}` as Intl.StringNumericLiteral
  return t('ledgerCredits', { value: amountFormat.format(decimal) })
}

function UsageSummary({ ledger, title, t }: {
  ledger: AccountLedger
  title: boolean
  t: Translate
}) {
  const total = title ? ledger.sessionMicro : ledger.turnMicro
  const models = title ? ledger.sessionModels : ledger.turnModels
  if (total === null) return <p className={css.scope}>{t('ledgerNone')}</p>
  return <div className={css.content}>
    <p className={css.total}>{credits(total, t)}</p>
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

function receiptLabel(props: ReadProps, ledger: AccountLedger | null | undefined): string {
  const { t, title, automatic } = props
  const entry = title ? t('ledgerTitle') : t('ledgerViewTurn')
  if (!automatic || ledger === undefined) return entry
  if (!ledger) return t('ledgerUnavailable')
  const micro = title ? ledger.sessionMicro : ledger.turnMicro
  if (micro === null) return entry
  const label = title ? t('ledgerConversation') : t('ledgerCurrent')
  return `${label} ${credits(micro, t)}`
}

function LedgerButton(props: ReadProps) {
  const { watch, refreshLedger, useReceipts, sessionId, number, title, t, openUsage } = props
  const [open, setOpen] = useState(false)
  const key = ledgerKey(sessionId, number)
  const ledger = useReceipts(rows => rows.get(key))
  // Historical turns read only when opened, never once per row on history replay.
  const active = props.automatic || open
  useEffect(() => {
    if (active) return watch(sessionId, number)
    return undefined
  }, [watch, active, sessionId, number])
  const refresh = useCallback(() => { refreshLedger(sessionId, number) }, [refreshLedger, sessionId, number])
  const close = useCallback(() => { setOpen(false) }, [])
  const showAccount = useCallback(() => { close(); openUsage() }, [close, openUsage])
  function show() {
    setOpen(true)
    if (active) refresh()
  }
  const label = receiptLabel(props, ledger)
  const dialogTitle = title ? t('ledgerTitle') : t('ledgerTurnTitle', { turn: number })
  return <>
    <button type="button" className={title ? css.header : css.reply}
      aria-haspopup="dialog" title={label} onClick={show}>
      {label}
      {!title && props.automatic && ledger?.turnMicro != null && <span>{t('ledgerDetails')}</span>}
    </button>
    {open && <Modal open title={dialogTitle} closeLabel={t('ledgerClose')} onClose={close}
      className={css.dialog ?? ''} contentClassName={css.scroll ?? ''}
      footer={<>
        <Button variant="outline" disabled={ledger === undefined} onClick={refresh}>{t('refresh')}</Button>
        <Button variant="primary" onClick={showAccount}>{t('ledgerAll')}</Button>
      </>}>
      {ledger === undefined && <p role="status" className={css.scope}>{t('mediaLoading')}</p>}
      {ledger === null && <p role="status" className={css.scope}>{t('ledgerRetry')}</p>}
      {ledger && <UsageSummary ledger={ledger} title={title} t={t} />}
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
 * @returns the current turn's charge or an on-demand link for an older turn.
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
