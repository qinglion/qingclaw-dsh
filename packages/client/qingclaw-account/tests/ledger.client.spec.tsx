// @vitest-environment jsdom
/** Settlement detail and the mounted, account-scoped reader behind both conversation positions. */
import { useSyncExternalStore } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { AccountLedger, LedgerSessionId } from '@deepseek-ai/dsh-deepseek-account/types'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { EMPTY_CHAT_SNAPSHOT } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { TurnLocation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ConversationLedger, TurnLedger } from '../src/client/ConversationLedger.tsx'
import { createLedgerStore, ledgerKey, type LedgerRows } from '../src/client/ledger-store.ts'
import { zh, type AccountKey } from '../src/client/locales.ts'
import type { QuotaState } from '../src/client/quota-store.ts'

afterEach(() => { cleanup(); vi.useRealTimers() })
const session = 'sess-abc' as LedgerSessionId
const stamp = '2026-12-19T07:04:34.263389+00:00'
const order = { model: 'deepseek-flash', kind: 'text', turn: 2, step: 2, purpose: 'chat', subtask: false,
  state: 'settled' as const, closedAt: stamp, id: 'call-2', chargedMicro: '382000' }
const turnOrders = [
  { ...order, state: 'held' as const, id: 'call-4', closedAt: null, chargedMicro: '0', step: 4 },
  { ...order, state: 'released' as const, id: 'call-3', chargedMicro: '0', step: 3 }, order,
]
const receipt: AccountLedger = {
  asOf: stamp, sessionMicro: '764000', turnMicro: '382000', pendingCount: 1, turnPendingCount: 1,
  settledCount: 2, turnSettledCount: 1, totalCount: 4, turnTotalCount: 3, turnOrders,
  sessionModels: [{ model: 'deepseek-flash', kind: 'text', chargedMicro: '764000', settledCount: 2 }],
  turnModels: [{ model: 'deepseek-flash', kind: 'text', chargedMicro: '382000', settledCount: 1 }],
  orders: [...turnOrders, { ...order, turn: 1, step: 1, id: 'call-1' }],
}

function fixture(result: AccountLedger | null = receipt, latest = 2) {
  const read = vi.fn(async (_session: LedgerSessionId, _turn: number): Promise<AccountLedger | null> => result)
  const source = createLedgerStore(read)
  const account = { signedIn: true, profile: undefined, usageUrl: '', topUpUrl: '', generation: 0 }
  const turn = { turn: latest, status: 'closed' } as TurnLocation
  const timeline = { turnOrder: Array.from({ length: latest }, (_, i) => i + 1), turns: new Map([[latest, turn]]) }
  const sessionSnapshot: { subagent: object | null } = { subagent: null }
  const subscribe = (notify: () => void) => source.subscribe(notify)
  const props = {
    ...({} as SessionStandardProps & GlobalStandardProps), sessionId: session, turn, seq: 10, openFile: vi.fn(),
    useAccount: <T,>(select: (state: QuotaState) => T) => select(account),
    useReceipts: <T,>(select: (rows: LedgerRows) => T) => select(useSyncExternalStore(subscribe, () => source.getSnapshot())),
    t: (key: string, params?: Record<string, unknown>) => zh[key as AccountKey].replace(/\{(\w+)\}/g,
      (_, name: string) => String(params?.[name])),
    openUsage: vi.fn(), watch: source.watch, refreshLedger: source.refresh,
  }
  props.useChat = select => select({ ...EMPTY_CHAT_SNAPSHOT, timeline })
  props.useSession = select => select(sessionSnapshot as Parameters<typeof select>[0])
  return { props, read, source, account, timeline, sessionSnapshot }
}

it('shares one read and explains the selected scope without exposing individual orders', async () => {
  const { read, props } = fixture()
  render(<><ConversationLedger {...props} /><TurnLedger {...props} /></>)
  await screen.findByRole('button', { name: '本对话已用 1 额度' })
  const turn = screen.getByRole('button', { name: /本轮已用 0 额度 本对话已用 1 额度/ })
  expect(read).toHaveBeenCalledExactlyOnceWith(session, 2)
  fireEvent.click(turn)
  const dialog = within(screen.getByRole('dialog', { name: '第 2 轮用量' }))
  expect(dialog.getByText('DeepSeek Flash')).toBeTruthy()
  expect(dialog.getByText('1 次')).toBeTruthy()
  expect(dialog.getAllByText('0 额度')).toHaveLength(2)
  expect(dialog.queryByText('1 额度')).toBeNull()
  expect(dialog.getByText(zh.ledgerTurnIncluded)).toBeTruthy()
  expect(dialog.getByText(zh.ledgerPending)).toBeTruthy()
  const details = dialog.getByText('会话号')
  expect(details.closest('details')?.open).toBe(false)
  fireEvent.click(details)
  expect(details.closest('details')?.open).toBe(true)
  expect(dialog.getByText(session)).toBeTruthy()
  expect(document.body.textContent).not.toMatch(/已释放|冻结|待结算|未标|关联|实扣|已扣|积分|第 4 步|call-|笔|订单/)
  fireEvent.click(dialog.getByRole('button', { name: '账号账单' }))
  expect(props.openUsage).toHaveBeenCalledOnce()
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '本对话已用 1 额度' }))
  expect(screen.getByText('2 次')).toBeTruthy()
  expect(screen.getByText(zh.ledgerPending)).toBeTruthy()
  expect(screen.queryByText(zh.ledgerTurnIncluded)).toBeNull()
  expect(document.body.textContent).not.toMatch(/已释放|冻结|待结算|未标|关联|实扣|已扣|积分|第 4 步|call-|笔|订单/)
  fireEvent.click(screen.getByRole('button', { name: '关闭' }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('pairs the latest turn with the full conversation after automatic continuations', async () => {
  const { props, read } = fixture({
    ...receipt, turnMicro: '48250000', sessionMicro: '1249750000', turnPendingCount: 0, pendingCount: 0,
    turnSettledCount: 3, settledCount: 75, turnTotalCount: 3, totalCount: 75,
    turnModels: [{ model: 'deepseek-flash', kind: 'text', chargedMicro: '48250000', settledCount: 3 }],
    sessionModels: [{ model: 'deepseek-flash', kind: 'text', chargedMicro: '1249750000', settledCount: 75 }],
  }, 4)
  render(<TurnLedger {...props} />)
  const latest = await screen.findByRole('button', { name: '本轮已用 48 额度 本对话已用 1,250 额度 查看明细' })
  expect(read).toHaveBeenCalledExactlyOnceWith(session, 4)
  fireEvent.click(latest)
  const dialog = within(screen.getByRole('dialog', { name: '第 4 轮用量' }))
  expect(dialog.getByText('3 次')).toBeTruthy()
  expect(dialog.getByText(zh.ledgerTurnIncluded)).toBeTruthy()
  expect(dialog.queryByText(zh.ledgerPending)).toBeNull()
  const reads = read.mock.calls.length
  fireEvent.click(dialog.getByRole('button', { name: '本对话已用 1,250 额度' }))
  expect(screen.getByRole('dialog', { name: '对话用量' })).toBeTruthy()
  expect(dialog.getByText('75 次')).toBeTruthy()
  expect(dialog.queryByText(zh.ledgerTurnIncluded)).toBeNull()
  fireEvent.click(dialog.getByRole('button', { name: '本轮已用 48 额度' }))
  expect(screen.getByRole('dialog', { name: '第 4 轮用量' })).toBeTruthy()
  expect(read).toHaveBeenCalledTimes(reads)
})

it('omits the conversation amount when both labels round to the same value', async () => {
  const { props } = fixture({ ...receipt, sessionMicro: '1400000', turnMicro: '1100000' })
  render(<TurnLedger {...props} />)
  await screen.findByRole('button', { name: '本轮已用 1 额度 查看明细' })
})

it('does not present pending-only usage as missing or zero', async () => {
  const { props } = fixture({
    ...receipt, turnMicro: null, turnSettledCount: 0, turnTotalCount: 1, turnOrders: [turnOrders[0]!], turnModels: [],
  })
  render(<TurnLedger {...props} />)
  fireEvent.click(screen.getByRole('button', { name: '查看本轮用量' }))
  await screen.findByText(zh.ledgerPending)
  expect(screen.queryByText(zh.ledgerNone)).toBeNull()
  expect(screen.queryByText(zh.ledgerTurnIncluded)).toBeNull()
  expect(screen.queryByText('0 额度')).toBeNull()
})

it('shows full tool and model totals for a long review, even when the latest page has only model calls', async () => {
  const modelRows = [
    { model: 'deepseek-flash', kind: 'text', chargedMicro: '2414400000', settledCount: 96 },
    { model: 'tool:ocr', kind: 'parse', chargedMicro: '120000000', settledCount: 10 },
    { model: 'tool:search', kind: 'search', chargedMicro: '80000000', settledCount: 16 },
  ]
  const recent = Array.from({ length: 20 }, (_, i) => ({ ...order, id: String(i), chargedMicro: '25150000' }))
  const { props } = fixture({
    ...receipt, sessionMicro: '2614400000', turnMicro: '2614400000',
    totalCount: 122, turnTotalCount: 122, pendingCount: 0, turnPendingCount: 0,
    settledCount: 122, turnSettledCount: 122, orders: recent, turnOrders: recent, sessionModels: modelRows, turnModels: modelRows,
  })
  render(<TurnLedger {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: /本轮已用 2,614 额度/ }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('2,614 额度')).toBeTruthy()
  const groups = dialog.getAllByRole('listitem')
  expect(groups.map(group => group.textContent)).toEqual([
    'DeepSeek Flash96 次2,414 额度', '文档识别10 次120 额度', '联网搜索16 次80 额度',
  ])
  expect(dialog.queryByText(/最近|笔|第.*步/)).toBeNull()
})

it('keeps unnumbered background usage in the conversation without exposing attribution labels', async () => {
  const { props } = fixture({
    ...receipt, unassignedTurnMicro: '382000',
    orders: [...turnOrders, { ...order, turn: 0, purpose: 'title', step: 1, id: 'call-1' }],
  }, 1)
  render(<><ConversationLedger {...props} /><TurnLedger {...props} /></>)
  fireEvent.click(await screen.findByRole('button', { name: '本对话已用 1 额度' }))
  expect(screen.getByText('2 次')).toBeTruthy()
  expect(screen.queryByText(/未标明轮次|已扣|关联/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '关闭' }))
  fireEvent.click(screen.getByRole('button', { name: '本轮已用 0 额度 查看明细' }))
  expect(screen.getByText('1 次')).toBeTruthy()
  expect(screen.queryByText(/未标明轮次|已扣|关联/)).toBeNull()
})

it('keeps the known total and account link on an older paginated response', async () => {
  const { turnModels: _removed, ...legacy } = receipt
  const { props } = fixture({ ...legacy, turnTotalCount: 122 })
  render(<TurnLedger {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: /本轮已用/ }))
  expect(screen.getByText('0 额度')).toBeTruthy()
  expect(screen.getByText('在账号账单中查看用量明细')).toBeTruthy()
  expect(screen.queryAllByRole('listitem')).toHaveLength(0)
})

it('reads historical turns only on demand, even when mounting many completed turns', async () => {
  const { read, timeline, props } = fixture()
  timeline.turnOrder.push(500)
  render(<>{Array.from({ length: 50 }, (_, index) => <TurnLedger {...props}
    key={index + 1} turn={{ ...props.turn, turn: index + 1 }} />)}</>)
  await Promise.resolve()
  expect(read).not.toHaveBeenCalled()
  fireEvent.click(screen.getAllByRole('button', { name: '查看本轮用量' })[1]!)
  await screen.findByText('DeepSeek Flash')
  expect(screen.getByText(zh.ledgerTurnIncluded)).toBeTruthy()
  expect(screen.queryByText(/本对话已用|1 额度/)).toBeNull()
  expect(read).toHaveBeenCalledExactlyOnceWith(session, 2)
})

it('shows no cached amount or open dialog across account changes', async () => {
  const { props, account, read, source } = fixture()
  const view = render(<TurnLedger {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: /本轮已用/ }))
  account.generation++
  read.mockResolvedValue(null)
  source.clear()
  view.rerender(<TurnLedger {...props} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText(/本轮已用/)).toBeNull()
  expect(await screen.findByText('用量暂不可用')).toBeTruthy()
})

it('distinguishes an unavailable read from missing attribution and explicit zero settlements', async () => {
  const { props, read } = fixture(null)
  render(<TurnLedger {...props} />)
  fireEvent.click(await screen.findByText('用量暂不可用'))
  expect(screen.getByText(session)).toBeTruthy()
  expect(screen.getByText(/无法获取用量/)).toBeTruthy()
  read.mockResolvedValue({ ...receipt, turnMicro: null, turnPendingCount: 0, turnOrders: [], turnTotalCount: 0, turnSettledCount: 0 })
  await waitFor(() => { expect(read).toHaveBeenCalledTimes(2) })
  fireEvent.click(screen.getByRole('button', { name: '刷新' }))
  await screen.findByText('暂无用量记录')
  expect(screen.queryByText('0 额度')).toBeNull()
  read.mockResolvedValue({ ...receipt, turnMicro: '0', turnPendingCount: 0 })
  fireEvent.click(screen.getByRole('button', { name: '刷新' }))
  await screen.findByText('0 额度')
})

it.each(['signed out', 'subtask', 'open turn'] as const)('does not send a request for %s', async (reason) => {
  const { props, account, sessionSnapshot, read } = fixture()
  if (reason === 'signed out') account.signedIn = false
  if (reason === 'subtask') sessionSnapshot.subagent = {}
  if (reason === 'open turn') props.turn = { ...props.turn, status: 'open' }
  render(<TurnLedger {...props} />)
  await Promise.resolve()
  expect(screen.queryByRole('button')).toBeNull()
  expect(read).not.toHaveBeenCalled()
})

it.each([
  ['1', '0'], ['499999', '0'], ['500000', '1'], ['1000000', '1'], ['12500000', '13'],
  ['999500000', '1,000'], ['9007199254740993', '9,007,199,255'],
  ['9223372036854499999', '9,223,372,036,854'], ['9223372036854500000', '9,223,372,036,855'],
])('rounds %s millionths only when displaying the turn charge', async (micro, display) => {
  const { props } = fixture({ ...receipt, turnMicro: micro })
  render(<TurnLedger {...props} />)
  await screen.findByText(`本轮已用 ${display} 额度`)
})

it('ignores obsolete grants and unmounted views, releases listeners and coalesces simultaneous requests', async () => {
  const deferred = Promise.withResolvers<AccountLedger>()
  const { source, read } = fixture(null)
  const notify = vi.fn()
  const unsubscribe = source.subscribe(notify)
  read.mockReturnValueOnce(deferred.promise)
  const old = source.watch(session, 2)
  const also = source.watch(session, 2)
  await Promise.resolve()
  source.refresh(session, 2)
  expect(read).toHaveBeenCalledOnce()
  source.clear()
  const current = source.watch(session, 2)
  old()
  also()
  deferred.resolve(receipt)
  await vi.waitFor(() => { expect(source.getSnapshot().get(ledgerKey(session, 2))).toBeNull() })
  expect(notify).toHaveBeenCalledTimes(2)
  unsubscribe()
  current()
  expect(notify).toHaveBeenCalledTimes(2)
  expect(source.getSnapshot().size).toBe(0)
  source.watch(session, 1)()
  await Promise.resolve()
  expect(read).toHaveBeenCalledTimes(2)
})

it('shares a bounded pending check schedule and never polls an unobserved receipt', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { source, read } = fixture()
  const title = source.watch(session, 2)
  const tail = source.watch(session, 2)
  await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(1)
  title()
  for (const [index, delay] of [2_000, 5_000, 15_000].entries()) {
    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(read).toHaveBeenCalledTimes(index + 1)
    await vi.advanceTimersByTimeAsync(1)
    expect(read).toHaveBeenCalledTimes(index + 2)
  }
  await vi.advanceTimersByTimeAsync(60_000)
  expect(read).toHaveBeenCalledTimes(4)
  expect(vi.getTimerCount()).toBe(0)
  tail()
})

it.each(['unmount', 'reset'] as const)('discards scheduled checks on %s', async (reason) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { source, read } = fixture()
  const close = source.watch(session, 2)
  await vi.advanceTimersByTimeAsync(0)
  expect(vi.getTimerCount()).toBe(1)
  if (reason === 'unmount') close()
  else source.clear()
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(read).toHaveBeenCalledOnce()
  expect(source.getSnapshot().size).toBe(0)
})

it.each(['timer', 'manual'] as const)('stops after settlement by %s refresh and avoids concurrent reads', async (trigger) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { source, read } = fixture()
  const close = source.watch(session, 2)
  const deferred = Promise.withResolvers<AccountLedger>()
  await vi.advanceTimersByTimeAsync(0)
  read.mockReturnValueOnce(deferred.promise)
  if (trigger === 'manual') source.refresh(session, 2)
  else await vi.advanceTimersByTimeAsync(2_000)
  source.refresh(session, 2)
  await vi.advanceTimersByTimeAsync(25_000)
  expect(read).toHaveBeenCalledTimes(2)
  deferred.resolve({ ...receipt, pendingCount: 0, turnPendingCount: 0, sessionMicro: '366000', turnMicro: '184000' })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(read).toHaveBeenCalledTimes(2)
  expect(source.getSnapshot().get(ledgerKey(session, 2))?.sessionMicro).toBe('366000')
  expect(vi.getTimerCount()).toBe(0)
  close()
})
