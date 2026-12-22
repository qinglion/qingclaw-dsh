// @vitest-environment jsdom
/** The signed-in usage section, including stale reads, pagination and the independent payment entry. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { zh, type AccountKey } from '../src/client/locales.ts'
import type { QuotaState } from '../src/client/quota-store.ts'
import { UsageSettings, type UsageInjected } from '../src/client/UsageSettings.tsx'
import type { UsageSessionLookup } from '../src/client/usage-sessions.ts'
import type { UsageQuery, UsageSummary } from '../src/usage.ts'

const account: QuotaState = {
  generation: 1, signedIn: true, topUpUrl: '', usageUrl: '',
  profile: {
    id: null, name: null, contact: null, plan: 'pro', subscriptionActive: true, subscriptionEndsAt: '2026-12-31',
    quotaRemaining: 5433.96, quotaTotal: 10000,
  },
}
const asOf = '2026-12-20T04:00:00Z'
const text = { kind: 'text', model: 'deepseek-flash', chargedMicro: '182000', settledCount: 1 }
const ocr = { kind: 'parse', model: 'tool:ocr', chargedMicro: '600000000', settledCount: 120 }
const sessionId = 'sess-abc'
const total = { settledCount: 121, chargedMicro: '600182000' }
const empty: UsageSummary = {
  asOf, period: 'month', settledCount: 0, chargedMicro: '0', unassignedMicro: '0', unassignedCount: 0,
  unassignedTurnMicro: '0', unassignedTurnCount: 0, sessions: [], models: [], turns: [], orders: [],
  sessionCount: 0, turnCount: 0, totalCount: 0,
}

function report(q: UsageQuery): UsageSummary {
  const subtotal = q.model ? ocr : total
  const count = subtotal.settledCount
  const page = q.page ?? 1
  const orders = Array.from({ length: count }, (_, i) => ({
    model: i < 120 ? ocr.model : text.model, kind: i < 120 ? ocr.kind : text.kind, turn: 2, sessionId,
    step: i + 1, closedAt: asOf, inputTokens: i < 120 ? 0 : 320, cacheReadTokens: i < 120 ? 0 : 600,
    outputTokens: i < 120 ? 0 : 120, units: i < 120 ? 3 : 0, chargedMicro: i < 120 ? '5000000' : text.chargedMicro,
  }))
  return {
    ...empty, ...subtotal, period: q.period ?? 'month', models: q.model ? [ocr] : [ocr, text],
    sessions: [{ sessionId, ...subtotal }], sessionCount: 1, turns: q.sessionId ? [{ turn: 2, ...subtotal }] : [],
    turnCount: q.sessionId ? 1 : 0, totalCount: count, orders: orders.slice((page - 1) * 20, page * 20),
  }
}

function fixture(read: UsageInjected['read'] = async q => report(q)) {
  return {
    ...({} as SessionStandardProps & GlobalStandardProps),
    close: vi.fn(),
    t: (key: string, params?: Record<string, unknown>) => zh[key as AccountKey].replace(/\{(\w+)\}/g,
      (_, name: string) => String(params?.[name])),
    useAccount: <T,>(select: (value: QuotaState) => T) => select(account),
    useUsageSessions: <T,>(select: (value: UsageSessionLookup) => T) => select(id => id === sessionId
      ? { title: '股权转让协议审查', workspace: '合同', openable: true, archived: false } : undefined),
    openSession: vi.fn(() => true),
    matchHistory: vi.fn<UsageInjected['matchHistory']>(),
    read: vi.fn(read), refresh: vi.fn(async () => undefined), openAccount: vi.fn(), openTopUp: vi.fn(), openWebsite: vi.fn(),
  }
}
function click(name: string | RegExp) {
  fireEvent.click(screen.getByRole('button', { name }))
}
const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
})
afterEach(() => {
  cleanup()
  if (scroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scroll)
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
})

it('shows actual charges across all 121 calls, drills into a paid tool in one turn and preserves the scope', async () => {
  const props = fixture()
  render(<UsageSettings {...props} />)
  expect(await screen.findByText('股权转让协议审查')).toBeTruthy()
  expect(screen.getByText('5,434')).toBeTruthy()
  expect(document.body.textContent).not.toMatch(/\d+\.\d+ 额度/)
  expect(screen.getAllByText('600 额度').length).toBeGreaterThan(0)
  expect(screen.getByText('调用 120 次')).toBeTruthy()
  click(/股权转让协议审查/)
  await screen.findByText('第 2 轮')
  click(/第 2 轮/)
  await screen.findByText('1 / 7')
  expect(screen.getAllByText('3 页')).toHaveLength(20)
  click('下一页')
  await screen.findByText('2 / 7')
  click(/文档识别/)
  await screen.findByText('1 / 6')
  expect(props.read.mock.lastCall?.[0]).toEqual({ sessionId, turn: 2, period: 'month', page: 1, model: 'tool:ocr' })
  expect(screen.getByText('600 额度')).toBeTruthy()
  click('返回')
  await screen.findByText('2 / 7')
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'week' } })
  await screen.findByText('1 / 7')
  expect(props.read.mock.lastCall?.[0]).toEqual({ sessionId, turn: 2, period: 'week' })
  expect(document.body.textContent).not.toMatch(/积分|待结算|已结算|冻结|订单|笔|sess-abc/)
})

it('keeps top-up available while loading, after a failure, and after an empty retry', async () => {
  const props = fixture(async () => empty)
  props.read.mockRejectedValueOnce(new DOMException('unavailable'))
  render(<UsageSettings {...props} />)
  click('去充值')
  expect(await screen.findByText(zh.ledgerRetry)).toBeTruthy()
  expect(screen.queryByText('0 额度')).toBeNull()
  click(/官网账单/)
  click('去充值')
  click('刷新')
  expect(await screen.findByText(zh.ledgerNone)).toBeTruthy()
  expect(screen.getByText('0 额度')).toBeTruthy()
  click('去充值')
  expect(props.openTopUp).toHaveBeenCalledTimes(3)
  expect(props.openWebsite).toHaveBeenCalledTimes(1)
})

it('drops outstanding and rendered reports on sign-out and ignores a late response from an older period', async () => {
  const first = Promise.withResolvers<UsageSummary>()
  const props = fixture(async () => empty)
  props.read.mockReturnValueOnce(first.promise)
  const page = render(<UsageSettings {...props} />)
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'yesterday' } })
  expect(props.read.mock.calls[0]?.[1].aborted).toBe(true)
  await screen.findByText(zh.ledgerNone)
  await act(async () => { first.resolve(report({})) })
  expect(screen.queryByText('股权转让协议审查')).toBeNull()
  props.read.mockResolvedValueOnce(report({}))
  click('刷新')
  await screen.findByText('股权转让协议审查')
  const signedOut = { ...account, signedIn: false, generation: 2, profile: undefined }
  page.rerender(<UsageSettings {...props} useAccount={select => select(signedOut)} />)
  expect(screen.queryByText('股权转让协议审查')).toBeNull()
  expect(props.read.mock.calls.at(-1)?.[1].aborted).toBe(true)
  click('登录')
  expect(props.openAccount).toHaveBeenCalledOnce()
})

it('rounds large totals and groups unattributed usage without inventing a conversation', async () => {
  const chargedMicro = '9007199254740993'
  const props = fixture(async () => ({
    ...empty, chargedMicro, settledCount: 1, totalCount: 1, unassignedCount: 1, unassignedMicro: chargedMicro,
    models: [{ ...text, chargedMicro }],
  }))
  render(<UsageSettings {...props} />)
  await screen.findByText('未关联对话的用量')
  expect(screen.getAllByText('9,007,199,255 额度').length).toBeGreaterThan(0)
  click(/未关联对话的用量/)
  await screen.findByText('调用明细')
  expect(props.read.mock.lastCall?.[0]).toEqual({ period: 'month', unassigned: true })
})

it('reuses an account report when changing dimensions and reads all pages without adding local estimates', async () => {
  const props = fixture()
  render(<UsageSettings {...props} />)
  await screen.findByText('股权转让协议审查')
  click('分析')
  click('模型与工具')
  click('调用明细')
  expect(props.read).toHaveBeenCalledTimes(1)
  for (let page = 2; page <= 7; page++) {
    click('下一页')
    await screen.findByText(`${page} / 7`)
  }
  expect(screen.getByText('0 额度')).toBeTruthy()
  expect(screen.getByText(/普通输入 320 · 缓存读取 600 · 输出 120/)).toBeTruthy()
  expect(screen.getByText('600 额度')).toBeTruthy()
})

it('lists usage outside conversations only once across multiple conversation pages', async () => {
  const props = fixture(async (query) => {
    const rows = Array.from({ length: 21 }, (_, i) => ({ sessionId: `case-${i}`, taskLabel: `审查任务 ${i}`, chargedMicro: '1000000', settledCount: 1 }))
    const offset = ((query.sessionPage ?? 1) - 1) * 20
    return {
      ...empty, sessionCount: rows.length, totalCount: 22, settledCount: 22, chargedMicro: '22000000',
      sessions: rows.slice(offset, offset + 20), unassignedCount: 1, unassignedMicro: '1000000',
      models: [{ ...text, chargedMicro: '22000000', settledCount: 22 }],
    }
  })
  render(<UsageSettings {...props} />)
  await screen.findByText('审查任务 0')
  expect(screen.getByText(zh.usageOther)).toBeTruthy()
  click('分析')
  expect(screen.getByText('未关联对话的用量')).toBeTruthy()
  click('下一页')
  await screen.findByText('审查任务 20')
  expect(screen.queryByText('未关联对话的用量')).toBeNull()
  expect(screen.getByText('22 额度')).toBeTruthy()
  expect(props.read.mock.lastCall?.[0]).toEqual({ period: 'month', sessionPage: 2 })
})

it('opens the exact local conversation from a charged call and leaves settings open if navigation becomes unavailable', async () => {
  const props = fixture()
  render(<UsageSettings {...props} />)
  await screen.findByText('合同')
  click('分析')
  click('调用明细')
  fireEvent.click(screen.getAllByRole('button', { name: '股权转让协议审查' })[0]!)
  await screen.findByText('第 2 轮')
  expect(props.read.mock.lastCall?.[0]).toEqual({ period: 'month', sessionId })
  props.openSession.mockReturnValueOnce(false)
  click(zh.usageOpen)
  expect(screen.getByText(zh.usageOpenFailed)).toBeTruthy()
  expect(props.close).not.toHaveBeenCalled()
  click(zh.usageOpen)
  expect(props.openSession).toHaveBeenCalledWith(sessionId)
  expect(props.close).toHaveBeenCalledOnce()
})

it('updates a late title and never offers to restore an archived conversation', async () => {
  const props = fixture()
  const page = render(<UsageSettings {...props} useUsageSessions={select => select(() => undefined)} />)
  await screen.findByText(zh.usageMissing)
  expect(document.body.innerHTML).not.toContain(sessionId)
  click(/未命名对话/)
  await screen.findByText('第 2 轮')
  expect(screen.queryByText(zh.usageOpen)).toBeNull()
  page.rerender(<UsageSettings {...props} useUsageSessions={select => select(() => ({
    title: '原对话标题', archived: true, openable: false,
  }))} />)
  expect(screen.getByText('原对话标题')).toBeTruthy()
  expect(screen.getByText(zh.usageArchived)).toBeTruthy()
  expect(screen.queryByText(zh.usageOpen)).toBeNull()
  expect(props.read).toHaveBeenCalledTimes(2)
  page.rerender(<UsageSettings {...props} />)
  expect(screen.getByText('股权转让协议审查')).toBeTruthy()
  expect(screen.getByText(zh.usageOpen)).toBeTruthy()
})

it('keeps reservations out of available and settled usage and removes them when released', async () => {
  const props = fixture()
  function view(held?: number, available = 0) {
    const profile = { ...account.profile!, quotaHeld: held ?? null, quotaRemaining: available }
    return <UsageSettings {...props} useAccount={select => select({ ...account, profile })} />
  }
  const page = render(view(85.3))
  await screen.findByText(zh.pauseReserved)
  expect(screen.getByRole('heading', { name: '账户余额' })).toBeTruthy()
  expect(screen.getByText('85')).toBeTruthy()
  expect(screen.getByText('当前可用 · 0')).toBeTruthy()
  expect(screen.getByText('任务暂占 · 85')).toBeTruthy()
  expect(screen.queryByText(/总额度|10,000/u)).toBeNull()
  expect((await screen.findAllByText('600 额度')).length).toBeGreaterThan(0)
  page.rerender(view(850, 9150))
  expect(screen.getByText('10,000')).toBeTruthy()
  expect(screen.getByText('剩余 100%')).toBeTruthy()
  expect(screen.getByText('当前可用 · 9,150')).toBeTruthy()
  expect(screen.getByText(zh.quotaHeldHint)).toBeTruthy()
  page.rerender(view(0.000001))
  expect(screen.getByText('任务暂占 · <1')).toBeTruthy()
  for (const held of [0, undefined]) {
    page.rerender(view(held))
    expect(screen.queryByText(/任务暂占|当前可用|总额度/u)).toBeNull()
    expect(screen.queryByText(zh.quotaHeldHint)).toBeNull()
  }
  expect(props.read).toHaveBeenCalledOnce()
})

it('labels independent memory reviews in rankings and calls without assigning them to a conversation', async () => {
  const id = 'mnemon-review-owner-v1-cc55a111-cf78-48ad-b123-0123456789ab'
  const result = { ...empty, ...text, totalCount: 1, sessionCount: 1, models: [text],
    sessions: [{ sessionId: id, ...text }], unassignedTurnCount: 1, unassignedTurnMicro: text.chargedMicro,
    orders: [{ ...text, sessionId: id, turn: 0, step: 1, closedAt: asOf, units: 0,
      inputTokens: 320, cacheReadTokens: 600, outputTokens: 120 }] }
  const props = fixture(async () => result)
  render(<UsageSettings {...props} />)
  await screen.findByText('后台记忆复盘')
  expect(screen.queryByText(zh.usageOther)).toBeNull()
  expect(screen.queryByText(zh.usageMissing)).toBeNull()
  click(/后台记忆复盘/)
  await screen.findByText(zh.usageOrders)
  expect(props.read.mock.lastCall?.[0]).toEqual({ period: 'month', sessionId: id })
  expect(screen.getByText(zh.usageMemoryReview)).toBeTruthy()
  expect(screen.queryByText(zh.usageOpen)).toBeNull()
  click('返回')
  await screen.findByText(zh.usageTop)
  click('分析')
  click('调用明细')
  click(zh.usageMemoryReview)
  expect(props.read.mock.lastCall?.[0]).toEqual({ period: 'month', sessionId: id })
  expect(document.body.innerHTML).not.toContain(id)
})

it('recognizes only complete Mnemon review identifiers and preserves other task labels', async () => {
  const ids = [
    'mnemon-review-v1-cc55a111-cf78-48ad-b123-0123456789ab',
    'mnemon-review-owner-v1-cc55a111-cf78-48ad-b123-0123456789ab-copy',
    'mnemon-task-v1-cc55a111-cf78-48ad-b123-0123456789ab',
  ]
  const sessions = ids.map((id, i) => ({
    sessionId: id, settledCount: 1, chargedMicro: '1000000', ...(i === 2 && { taskLabel: '自动整理' }),
  }))
  const props = fixture(async () => ({ ...empty, sessionCount: 3, totalCount: 3, settledCount: 3, chargedMicro: '3000000', sessions }))
  render(<UsageSettings {...props} />)
  await screen.findByText(zh.usageMemoryReview)
  expect(screen.getByText(zh.usageMissing)).toBeTruthy()
  expect(screen.getByText('自动整理')).toBeTruthy()
  expect(screen.getByText('3 额度')).toBeTruthy()
  click('分析')
  expect(screen.getByText(zh.usageRounded)).toBeTruthy()
})

it('keeps a verified task name through paging and filters without opening a fabricated chat', async () => {
  const id = 'mem-B51-example'
  const taskLabel = '记忆测试 · 完整记忆 · 长对话补测 51'
  const props = fixture(async (q) => {
    const result = report(q)
    return {
      ...result, sessions: [{ ...total, sessionId: id, taskLabel }],
      orders: result.orders.map(row => ({ ...row, sessionId: id, taskLabel })),
    }
  })
  render(<UsageSettings {...props} />)
  await screen.findByText(taskLabel)
  expect(screen.getByText(zh.usageTask)).toBeTruthy()
  click(/记忆测试/)
  await screen.findByText('第 2 轮')
  click(/第 2 轮/)
  await screen.findByText('1 / 7')
  click('下一页')
  await screen.findByText('2 / 7')
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'all' } })
  await screen.findByText('1 / 7')
  expect(screen.getByText(/记忆测试 · 完整记忆 · 长对话补测 51 · 第 2 轮/)).toBeTruthy()
  expect(props.read.mock.lastCall?.[0]).toEqual({ sessionId: id, turn: 2, period: 'all' })
  expect(screen.queryByText(zh.usageOpen)).toBeNull()
  expect(document.body.innerHTML).not.toContain(id)
  expect(props.openSession).not.toHaveBeenCalled()
})

it('keeps unlinked scope while drilling into model charges', async () => {
  const props = fixture(async (q) => {
    const result = report(q)
    return {
      ...result, sessions: [], sessionCount: 0, unassignedCount: result.settledCount,
      unassignedMicro: result.chargedMicro, orders: result.orders.map(row => ({ ...row, turn: 0, sessionId: '' })),
    }
  })
  render(<UsageSettings {...props} />)
  await screen.findByText(zh.usageOtherHint)
  click(/未关联对话的用量/)
  await screen.findByText('1 / 7')
  click(/文档识别/)
  await screen.findByText('1 / 6')
  expect(props.read.mock.lastCall?.[0]).toEqual({ period: 'month', unassigned: true, page: 1, model: ocr.model })
  expect(screen.queryByText(zh.usageOpen)).toBeNull()
})

it('keeps the signed-in report available on failure, retries local matching and resets on refresh', async () => {
  const before = { ...empty, ...total, unassignedCount: 121, unassignedMicro: total.chargedMicro, totalCount: 121 }
  const props = fixture(async () => before)
  props.matchHistory.mockRejectedValueOnce(new DOMException('unavailable'))
    .mockResolvedValueOnce({ recovered: 121, read: async q => report(q) })
  render(<UsageSettings {...props} />)
  await screen.findByText(zh.usageMatchHistory)
  click(zh.usageMatchHistory)
  await screen.findByText(zh.usageMatchError)
  expect(screen.getByText(zh.usageOther)).toBeTruthy()
  click(zh.usageMatchHistory)
  await screen.findByText('股权转让协议审查')
  expect(screen.getByText(/已将 121 次调用/)).toBeTruthy()
  expect(screen.queryByText(zh.usageOther)).toBeNull()
  click(zh.refresh)
  await screen.findByText(zh.usageOther)
  expect(screen.queryByText('股权转让协议审查')).toBeNull()
})

it('shows task subtotals within the existing total and aborts old matching on a period change', async () => {
  const props = fixture(async () => ({
    ...empty, ...total, unassignedCount: 121, unassignedMicro: total.chargedMicro, totalCount: 121,
    tasks: [{ task: 'ocr', settledCount: 120, chargedMicro: ocr.chargedMicro }],
  }))
  const pending = Promise.withResolvers<Awaited<ReturnType<UsageInjected['matchHistory']>>>()
  props.matchHistory.mockReturnValue(pending.promise)
  render(<UsageSettings {...props} />)
  await screen.findByText(zh.usageOutside)
  expect(screen.getByText(/独立任务 · 文档识别/)).toBeTruthy()
  expect(screen.getByText('0 额度')).toBeTruthy()
  click(zh.usageMatchHistory)
  expect(screen.getByText(zh.usageMatching)).toBeTruthy()
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'week' } })
  expect(props.matchHistory.mock.calls[0]?.[1].aborted).toBe(true)
  await act(async () => { pending.resolve({ recovered: 121, read: async q => report(q) }) })
  expect(screen.queryByText('股权转让协议审查')).toBeNull()
})
