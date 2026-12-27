/** Account-wide gateway usage in the QingClaw settings section. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { USAGE_PAGE_SIZE, type HistoryView, type UsageTask, type UsagePeriod, type UsageQuery, type UsageSummary } from '../usage.ts'
import { planTier } from './AccountSettingsSection.tsx'
import { formatBalance, heldCredits } from './formatCredits.ts'
import { accountBalance, balancePercent } from './quota-warning.ts'
import type { QuotaState } from './quota-store.ts'
import { credits, displayName } from './usage-format.ts'
import type { UsageSessionLookup } from './usage-sessions.ts'
import css from './UsageSettings.module.css'

/** Account session, signed-in reads and navigation supplied by the plugin. */
export interface UsageInjected {
  readonly hooks: {
    readonly account: HostObservable<QuotaState>
    readonly usageSessions: HostObservable<UsageSessionLookup>
  }
  readonly matchHistory: (period: UsagePeriod, signal: AbortSignal) => Promise<HistoryView>
  readonly read: (query: UsageQuery, signal: AbortSignal) => Promise<UsageSummary>
  readonly refresh: () => Promise<void>
  readonly openAccount: () => void
  readonly openTopUp: () => void
  readonly openWebsite: () => void
  readonly openSession: (id: string) => boolean
}

type Props = PropsRuntime<'settings.section'> & PropsLocale<'qingclaw.account'> & InjectFace<UsageInjected>
type Translate = Props['t']
type Profile = NonNullable<QuotaState['profile']>
type Dimension = 'sessions' | 'models' | 'orders'
type Screen = {
  view: 'overview' | Dimension | 'turns'
  query: UsageQuery
  taskLabel?: string | undefined
}
const periods = {
  today: 'usageToday', yesterday: 'usageYesterday', week: 'usageWeek',
  month: 'usageMonth', previous: 'usagePrevious', all: 'usageAll',
} as const
const dimensions = { sessions: 'usageTop', models: 'usageModels', orders: 'usageOrders' } as const
const periodNames = Object.keys(periods) as UsagePeriod[]
const dimensionNames = Object.keys(dimensions) as Dimension[]
const timestamp = new Intl.DateTimeFormat(undefined, {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})

/**
 * @param props - navigation icon sizing.
 * @returns the usage gauge for the native settings list.
 */
export function UsageIcon({ size }: PropsRuntime<'settings.section.icon'>) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
    <path d="M5 19a10 10 0 1 1 14 0M13.5 10.5 18 6" />
    <circle cx="12" cy="12" r="2.1" />
  </svg>
}

function Balance({ profile, openTopUp, t }: Pick<Props, 'openTopUp' | 't'> & { profile: Profile | undefined }) {
  const balance = accountBalance(profile)
  const available = profile?.quotaRemaining
  const held = heldCredits(profile?.quotaHeld)
  const tier = planTier(profile?.plan, profile?.subscriptionActive)
  const personalPlan = tier === 'pro' ? 'planPro' : 'planFree'
  const share = balancePercent(balance, profile?.quotaTotal)
  return <section className={css.balance}>
    <div className={css.row}>
      <div>
        <div className={css.line}>
          <h3>{t('quotaBalance')}</h3>
          {tier && <span className={css.badge}>{t(tier === 'team' ? 'planTeam' : personalPlan)}</span>}
          {tier && tier !== 'free' && profile?.subscriptionEndsAt &&
            <small>{t('planEndsAt', { date: profile.subscriptionEndsAt.slice(0, 10) })}</small>}
        </div>
        <div className={css.line}>
          <div className={css.number}>{balance === undefined ? t('quotaUnknown') : formatBalance(balance)}</div>
          {share !== undefined && <small>{t('usageRemaining', { percent: share > 0 && Math.round(share) === 0 ? '<1' : Math.round(share) })}</small>}
        </div>
      </div>
      <Button variant="primary" onClick={openTopUp}>{t('topUp')}</Button>
    </div>
    {held && <div className={css.hold}>
      {available != null && <span>{t('quotaRemaining')} · {formatBalance(Math.max(0, available))}</span>}
      <span>{t('quotaHeld')} · {held}</span>
      <small>{available != null && available <= 0 && balance !== undefined && balance > 0
        ? t('pauseReserved') : t('quotaHeldHint')}</small>
    </div>}
    {share !== undefined && <div className={css.track} aria-hidden="true"><div style={{ width: `${share}%` }} /></div>}
  </section>
}

// Mnemon assigns independent v4 UUIDs to idle reviews and their owners.
// Match only these two complete formats. Neither identifies the originating conversation.
const memoryReview = /^mnemon-review-(?:owner-)?v1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

function identity(id: string, taskLabel: string | undefined, lookup: UsageSessionLookup, t: Translate) {
  const local = lookup(id)
  if (memoryReview.test(id)) return {
    name: t('usageMemoryReview'),
    detail: local?.title || taskLabel || t('usageStandalone'),
    openable: false,
  }
  if (local) return {
    name: local.title || t('usageUntitled'),
    detail: [local.workspace, local.archived && t('usageArchived')].filter(Boolean).join(' · '),
    openable: local.openable,
  }
  if (taskLabel) return { name: taskLabel, detail: t('usageTask'), openable: false }
  return { name: t('usageUntitled'), detail: t('usageMissing'), openable: false }
}

function Ranking({ name, id, detail, taskLabel, amount, count, total, drill, query, turn, model, unassigned, t }: {
  name: string
  id?: string
  detail?: string
  taskLabel?: string | undefined
  amount: string
  count: number
  total: string
  drill?: ResultsProps['drill'] | undefined
  query: UsageQuery
  turn?: number
  model?: string
  unassigned?: boolean
  t: Translate
}) {
  function open() {
    const period = query.period ?? 'month'
    if (id) drill?.({ view: 'turns', query: { period, sessionId: id }, taskLabel })
    else if (turn) drill?.({ view: 'orders', query: { ...query, turn } })
    else if (unassigned) drill?.({ view: 'orders', query: { period, unassigned: true } })
    else if (model) drill?.({ view: 'orders', query: { ...query, page: 1, model } })
  }
  const content = <>
    <span className={css.row}>
      <span className={css.line}>
        <bdi>{name}</bdi>
        {detail && <small><bdi>{detail}</bdi></small>}
        <small>{t('usageCalls', { count: count.toLocaleString() })}</small>
      </span>
      <span className={css.charge}>{credits(amount, t)}{drill && <span aria-hidden="true"> ›</span>}</span>
    </span>
    <span className={css.track} aria-hidden="true">
      <span style={{ width: `${Number(amount) / Number(total) * 100}%` }} />
    </span>
  </>
  return drill
    ? <button type="button" className={css.ranking} onClick={open}>{content}</button>
    : <div className={css.ranking}>{content}</div>
}

function taskName(task: UsageTask, t: Translate): string {
  switch (task) {
    case 'ocr': return t('ledgerOcr')
    case 'asr': return t('ledgerTranscribe')
    case 'fetch': return t('ledgerFetch')
    case 'search': return t('ledgerSearch')
    case 'memory': return t('usageMemory')
    case 'compact': return t('usageCompactTask')
    case 'title': return t('usageTitleTask')
    case 'subagent': return t('usageAgentTask')
    case 'image': return t('usageImageTask')
    case 'audio': return t('usageAudioTask')
    case 'video': return t('usageVideoTask')
  }
}

type MatchState = 'idle' | 'reading' | 'failed' | 'large' | HistoryView

type ResultsProps = Pick<Props, 't'> & {
  history: MatchState
  reconcile: () => void
  lookup: UsageSessionLookup
  report: UsageSummary
  screen: Screen
  drill: (screen: Screen) => void
  paginate: (screen: Screen) => void
  show: (view: Dimension) => void
}

function Outside({ report, screen, t, drill, history, reconcile }: ResultsProps) {
  const tasks = report.tasks ?? []
  const missing = report.unassignedCount - tasks.reduce((n, row) => n + row.settledCount, 0)
  const remainder = tasks.reduce((n, row) => n - BigInt(row.chargedMicro), BigInt(report.unassignedMicro))
  let note: string | undefined
  if (history === 'reading') note = t('usageMatching')
  else if (history === 'failed') note = t('usageMatchError')
  else if (history === 'large') note = t('usageMatchLimit')
  else if (history === 'idle') note = t('usageMatchInfo')
  return <div className={css.unassigned}>
    <Ranking name={t(tasks.length ? 'usageOutside' : 'usageOther')} amount={report.unassignedMicro}
      count={report.unassignedCount} total={report.chargedMicro} t={t} drill={drill} query={screen.query} unassigned />
    {tasks.length > 0 && <div className={css.subtotals}>
      {tasks.map(row => row.task && <div className={css.row} key={row.task}>
        <small>{t('usageStandalone')} · {taskName(row.task, t)} · {t('usageCalls', { count: row.settledCount.toLocaleString() })}</small>
        <small>{credits(row.chargedMicro, t)}</small>
      </div>)}
      {missing > 0 && <div className={css.row}>
        <small>{t('usageNoOrigin')} · {t('usageCalls', { count: missing.toLocaleString() })}</small>
        <small>{credits(remainder.toString(), t)}</small>
      </div>}
    </div>}
    {missing > 0 && typeof history === 'string' && <>
      <small>{t('usageOtherHint')}</small>
      <div className={css.row}>
        <button className={css.link} type="button" disabled={history === 'reading'} onClick={reconcile}>
          {t('usageMatchHistory')}
        </button>
        <small role="status">{note}</small>
      </div>
    </>}
  </div>
}

function Rankings(props: ResultsProps) {
  const { report, screen, t, lookup, drill, show } = props
  const { view, query } = screen
  const preview = view === 'overview'
  const { chargedMicro: total } = report
  return <>
    {(preview || view === 'sessions') && <section>
      {preview && <div className={css.row}>
        <h3>{report.sessionCount > 0 ? t('usageTop') : t('usageSessions')}</h3>
        <button className={css.link} type="button" onClick={() => { show('sessions') }}>{t('usageMore')}</button>
      </div>}
      {report.sessions.slice(0, preview ? 3 : undefined).map((row) => {
        const { name, detail } = identity(row.sessionId, row.taskLabel, lookup, t)
        return <Ranking key={row.sessionId} id={row.sessionId} name={name} detail={detail} taskLabel={row.taskLabel}
          amount={row.chargedMicro} count={row.settledCount} total={total} t={t}
          drill={drill} query={query} />
      })}
      {report.unassignedCount > 0 && (query.sessionPage ?? 1) === 1 && <Outside {...props} />}
    </section>}
    {(preview || view === 'models') && <ModelRows report={report} screen={screen} t={t} show={show} drill={drill} />}
    {view === 'turns' && report.turnCount > 0 && <section>
      <div className={css.row}>
        <h3>{t('ledgerTitle')}</h3>
        <button type="button" className={css.link}
          onClick={() => { drill({ view: 'orders', query }) }}>{t('usageOrders')}</button>
      </div>
      {report.turns.map(row => <Ranking key={row.turn} name={t('usageTurn', { turn: row.turn })}
        amount={row.chargedMicro} count={row.settledCount} total={total} t={t}
        drill={drill} query={query} turn={row.turn} />)}
      {report.unassignedTurnCount > 0 && (query.turnPage ?? 1) === 1 && <Ranking name={t('ledgerOther')}
        amount={report.unassignedTurnMicro} count={report.unassignedTurnCount} total={total} t={t} query={query} />}
    </section>}
  </>
}

function ModelRows({ report, screen, t, drill, show }: Pick<ResultsProps, 'report' | 'screen' | 't' | 'drill' | 'show'>) {
  const preview = screen.view === 'overview'
  return <section>
    {preview && <div className={css.row}>
      <h3>{t('usageModels')}</h3>
      <button className={css.link} type="button" onClick={() => { show('models') }}>{t('usageMore')}</button>
    </div>}
    {!preview && screen.view !== 'models' && <h3>{t('usageModels')}</h3>}
    {report.models.slice(0, preview ? 4 : undefined).map(row =>
      <Ranking key={JSON.stringify([row.model, row.kind])} name={displayName(row, t)}
        amount={row.chargedMicro} count={row.settledCount} total={report.chargedMicro} t={t}
        query={screen.query} model={row.model}
        drill={/^[A-Za-z0-9._:@-]{1,128}$/u.test(row.model) ? drill : undefined} />)}
  </section>
}

function usageUnits(kind: string, units: number, t: Translate) {
  const count = units.toLocaleString()
  switch (kind) {
    case 'parse': return t('usagePages', { count })
    case 'transcribe':
    case 'video': return t('usageSeconds', { count })
    case 'image': return t('usageImages', { count })
    case 'audio': return t('usageChars', { count })
    case 'fetch':
    case 'search': return t('ledgerCalls', { count })
    default: return t('usageUnits', { count })
  }
}

function Orders({ report, screen, t, lookup, drill }: ResultsProps) {
  return <section>
    <h3>{t('usageOrders')}</h3>
    <ol className={css.list}>
      {report.orders.map((row, index) => <li key={index}>
        <div className={css.row}>
          <div className={css.line}>
            <bdi>{displayName(row, t)}</bdi>
            <small><time dateTime={row.closedAt}>{timestamp.format(new Date(row.closedAt))}</time></small>
          </div>
          <span className={css.charge}>{credits(row.chargedMicro, t)}</span>
        </div>
        <div className={css.line}>
          {!screen.query.sessionId && row.sessionId &&
            <button type="button" className={css.link} onClick={() => {
              drill({ view: 'turns', query: { period: screen.query.period ?? 'month', sessionId: row.sessionId }, taskLabel: row.taskLabel })
            }}><bdi>{identity(row.sessionId, row.taskLabel, lookup, t).name}</bdi></button>}
          {row.task ? <small>{t('usageStandalone')} · {taskName(row.task, t)}</small>
            : !row.sessionId && !screen.query.unassigned && <small>{t('usageOther')}</small>}
          {row.turn > 0 && !screen.query.turn && <small>{t('usageTurn', { turn: row.turn })}</small>}
          {(row.inputTokens > 0 || row.cacheReadTokens > 0 || row.outputTokens > 0) && <small>{t('usageTokens', {
            input: row.inputTokens.toLocaleString(), cache: row.cacheReadTokens.toLocaleString(), output: row.outputTokens.toLocaleString(),
          })}</small>}
          {row.units > 0 && <small>{usageUnits(row.kind, row.units, t)}</small>}
        </div>
      </li>)}
    </ol>
  </section>
}

function Results(props: ResultsProps) {
  const { report, screen, t, paginate } = props
  const { view, query } = screen
  const calls = view === 'orders' || (view === 'turns' && !report.turnCount)
  const rankingPage = view === 'turns' ? 'turnPage' : 'sessionPage'
  const key = calls ? 'page' : rankingPage
  const page = query[key] ?? 1
  let count = 0
  if (calls) count = report.totalCount
  else if (view === 'sessions') count = report.sessionCount
  else if (view === 'turns') count = report.turnCount
  const pages = Math.max(1, Math.ceil(count / USAGE_PAGE_SIZE))
  const go = useCallback((next: number) => {
    paginate({ view, query: { ...query, [key]: next } })
  }, [key, query, paginate, view])
  const previous = useCallback(() => { go(Math.min(page - 1, pages)) }, [go, page, pages])
  const next = useCallback(() => { go(page + 1) }, [go, page])
  return <>
    <div className={css.row}>
      <div>
        <h3>{t(periods[report.period])} · {t('usageUsed')}</h3>
        <div className={css.number}>{credits(report.chargedMicro, t)}</div>
      </div>
      <div className={css.metadata}>
        <span>{t('usageCalls', { count: report.settledCount.toLocaleString() })}</span>
        <small>{t('usageAsOf', { time: timestamp.format(new Date(report.asOf)) })}</small>
      </div>
    </div>
    {view !== 'overview' && report.settledCount > 1 && <small>{t('usageRounded')}</small>}
    {calls && (query.sessionId || query.unassigned) && !query.model && report.models.length > 1 && <ModelRows {...props} />}
    {report.settledCount === 0 && <p role="status">{t('ledgerNone')}</p>}
    {report.settledCount !== 0 && (calls ? <Orders {...props} /> : <Rankings {...props} />)}
    {(pages > 1 || page > 1) && <div className={css.paging}>
      <Button variant="outline" disabled={page <= 1} onClick={previous}>{t('usagePrev')}</Button>
      <span>{page} / {pages}</span>
      <Button variant="outline" disabled={page >= pages} onClick={next}>{t('usageNext')}</Button>
    </div>}
  </>
}

function Report({ screen, revision, read, ...props }: Omit<ResultsProps, 'report'> & Pick<Props, 'read'> & { revision: number }) {
  const { t } = props
  const [result, setResult] = useState<{ query: UsageQuery; revision: number; data: UsageSummary | null }>()
  const { query } = screen
  useEffect(() => {
    const controller = new AbortController()
    const finish = (data: UsageSummary | null) => {
      if (!controller.signal.aborted) setResult({ query, revision, data })
    }
    void read(query, controller.signal).then(finish, () => { finish(null) })
    return () => { controller.abort() }
  }, [read, query, revision])
  if (result?.query !== query || result.revision !== revision) return <p role="status">{t('mediaLoading')}</p>
  if (!result.data) return <p role="status">{t('ledgerRetry')}</p>
  return <Results {...props} screen={screen} report={result.data} />
}

function Scope({ screen, lookup, t, openSession, close, back }: Pick<Props, 't' | 'openSession' | 'close'> & {
  screen: Screen
  lookup: UsageSessionLookup
  back: () => void
}) {
  const [failed, setFailed] = useState(false)
  const { sessionId, turn, model, unassigned } = screen.query
  const session = sessionId ? identity(sessionId, screen.taskLabel, lookup, t) : undefined
  const scope = [
    session?.name, unassigned && t('usageOther'), turn && t('usageTurn', { turn }),
    model && displayName({ model }, t),
  ].filter(Boolean).join(' · ')
  const open = useCallback(() => {
    if (sessionId && openSession(sessionId)) close()
    else setFailed(true)
  }, [close, openSession, sessionId])
  return <div className={css.row}>
    <div className={css.line}>
      <button type="button" className={css.link} onClick={back}>
        <span aria-hidden="true">‹ </span>{t('usageBack')}
      </button>
      <h3><bdi>{scope}</bdi></h3>
      {session?.detail && <small><bdi>{session.detail}</bdi></small>}
    </div>
    {session?.openable && <Button variant="outline" onClick={open}>{t('usageOpen')}</Button>}
    {failed && <small role="status">{t('usageOpenFailed')}</small>}
  </div>
}

function Dashboard({ t, profile, read, matchHistory, refresh, openTopUp, openWebsite, useUsageSessions, openSession, close }:
  Omit<Props, 'useAccount'> & { profile: Profile | undefined }) {
  const [first, setFirst] = useState<Screen>({ view: 'overview', query: { period: 'month' } })
  const [path, setPath] = useState<Screen[]>([])
  const [revision, setRevision] = useState(0)
  const anchor = useRef<HTMLElement>(null)
  const screen = path.at(-1) ?? first
  const { query, view } = screen
  const period = query.period ?? 'month'
  const overview = view === 'overview'
  const lookup = useUsageSessions(value => value)
  const [history, setHistory] = useState<MatchState>('idle')
  const active = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => { active.current?.abort() }, [])
  function resetHistory() {
    active.current?.abort()
    setHistory('idle')
  }
  const reconcile = useCallback(() => {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    setHistory('reading')
    void matchHistory(period, controller.signal).then((view) => {
      if (controller.signal.aborted) return
      setHistory(view)
      setRevision(value => value + 1)
    }, (error: unknown) => {
      if (!controller.signal.aborted) setHistory(error instanceof DOMException && error.name === 'QuotaExceededError' ? 'large' : 'failed')
    })
  }, [matchHistory, period])
  const scrollUp = useCallback(() => { anchor.current?.scrollIntoView({ block: 'nearest' }) }, [])
  const show = useCallback((next: 'overview' | Dimension) => {
    if (next === first.view && !path.length) return
    const base = first.query
    setFirst({ view: next, query: base.page || base.sessionPage ? { period } : base })
    setPath([])
    scrollUp()
  }, [first, path.length, period, scrollUp])
  const drill = useCallback((next: Screen) => {
    setPath([...path, next.query.sessionId && next.query.sessionId === query.sessionId ? { ...next, taskLabel: screen.taskLabel } : next])
    scrollUp()
  }, [path, scrollUp, query.sessionId, screen.taskLabel])
  const paginate = useCallback((next: Screen) => {
    if (path.length) setPath([...path.slice(0, -1), { ...next, taskLabel: screen.taskLabel }])
    else setFirst(next)
    scrollUp()
  }, [path, scrollUp, screen.taskLabel])
  const back = useCallback(() => {
    setPath(stack => stack.slice(0, -1))
    scrollUp()
  }, [scrollUp])
  function selectPeriod(value: string) {
    const next = periodNames.find(name => name === value)
    if (!next) return
    resetHistory()
    const reset = ({ view, query, taskLabel }: Screen): Screen => {
      const { sessionId, model, unassigned, turn } = query
      return { view, taskLabel, query: {
        period: next, ...(sessionId && { sessionId }), ...(model && { model }),
        ...(unassigned && { unassigned }), ...(turn && { turn }),
      } }
    }
    setFirst(reset(first))
    setPath(path.map(reset))
  }
  function reload() {
    resetHistory()
    void refresh()
    setRevision(value => value + 1)
  }
  return <div className={css.page}>
    <header ref={anchor}>
      <h2>{t('usageTitle')}</h2>
      <p>{t('usageHint')}</p>
    </header>
    <div className={css.row}>
      <div className={css.tabs}>
        <button type="button" aria-pressed={overview} onClick={() => { show('overview') }}>{t('usageOverview')}</button>
        <button type="button" aria-pressed={!overview} onClick={() => { show('sessions') }}>{t('usageAnalysis')}</button>
      </div>
      <div className={css.line}>
        <select aria-label={t('usagePeriod')} value={period} onChange={(event) => { selectPeriod(event.target.value) }}>
          {periodNames.map(key => <option key={key} value={key}>{t(periods[key])}</option>)}
        </select>
        <button type="button" className={css.link} onClick={reload}>{t('refresh')}</button>
      </div>
    </div>
    {overview && <Balance t={t} profile={profile} openTopUp={openTopUp} />}
    {!overview && (path.length === 0 ? <div className={css.tabs}>
      {dimensionNames.map(tab => <button key={tab} type="button" onClick={() => { show(tab) }}
        aria-pressed={tab === view}>{t(dimensions[tab])}</button>)}
    </div> : <Scope key={query.sessionId} screen={screen} t={t} lookup={lookup} openSession={openSession}
      close={close} back={back} />)}
    {typeof history === 'object' && <small role="status">
      {history.recovered ? t('usageMatchDone', { count: history.recovered.toLocaleString() }) : t('usageMatchEmpty')}
    </small>}
    <Report t={t} history={history} reconcile={reconcile} read={typeof history === 'object' ? history.read : read}
      lookup={lookup} revision={revision} screen={screen} show={show} drill={drill} paginate={paginate} />
    <footer className={css.row}>
      <button type="button" className={css.link} onClick={openWebsite}>{t('usageSite')} ↗</button>
      {!overview && <Button variant="outline" onClick={openTopUp}>{t('topUp')}</Button>}
    </footer>
  </div>
}

/**
 * @param props - authenticated account hooks and localized navigation actions.
 * @returns an isolated usage report for the current grant, or the sign-in entry.
 */
export function UsageSettings(props: Props) {
  const { t, useAccount, openAccount, refresh } = props
  const account = useAccount(value => value)
  useEffect(() => { void refresh() }, [refresh])
  if (!account.signedIn) return <section className={css.page}>
    <h2>{t('usageTitle')}</h2>
    <p>{t('signedOutHint')}</p>
    <div><Button variant="primary" onClick={openAccount}>{t('signIn')}</Button></div>
  </section>
  return <Dashboard key={`${account.generation}/${account.profile?.id ?? ''}`} {...props} profile={account.profile} />
}
