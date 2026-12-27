// @vitest-environment jsdom
/** The pause card retains completed work while the same account's credit status changes. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { OutputPauseOwnerProps, TurnPauseOwnerProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { chatCreditMessages, zh, type AccountKey } from '../src/client/locales.ts'
import type { QuotaState } from '../src/client/quota-store.ts'
import type { ResumeControls } from '../src/client/ResumeActions.tsx'
import { continueWork } from '../src/client/continue-work.ts'
import { WorkPause } from '../src/client/WorkPause.tsx'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function fixture(code: (TurnPauseOwnerProps | OutputPauseOwnerProps)['code'], resumeTurn?: number) {
  const controls = {
    checkQuota: vi.fn<ResumeControls['checkQuota']>().mockResolvedValue('unavailable'),
    refresh: vi.fn<ResumeControls['refresh']>(),
    openTopUp: vi.fn(),
    showPause: vi.fn(() => vi.fn()),
    resume: vi.fn<ResumeControls['resume']>(),
  }
  const openFile = vi.fn()
  const turn = resumeTurn === undefined ? {} : { resumeTurn }
  const message = code === 'ACCOUNT_QUOTA' ? 'message.failure.accountQuota' : 'message.failure.quotaHeld'
  const matched: TurnPauseOwnerProps | OutputPauseOwnerProps = code === 'OUTPUT_LIMIT'
    ? { code, ...turn, advice: '已保留本轮进度' }
    : {
      code, openFile, ...turn,
      advice: chatCreditMessages.zh[message],
      progress: {
        completed: 1, total: 2, lastDone: '整理摘要', next: '核对证据', files: ['sample/result.md'],
        fileCount: 1, tools: 5, readCount: 2, latestSources: 3, hasReply: true,
      },
    }
  const standard = {
    ...({} as GlobalStandardProps & SessionStandardProps),
    sessionId: 'session-test' as SessionStandardProps['sessionId'],
  }
  function card(quotaRemaining: number | null, quotaHeld: number | null, generation = 1) {
    const state: QuotaState = {
      generation, signedIn: true, topUpUrl: '', usageUrl: '',
      profile: { id: null, name: null, contact: null, quotaRemaining, quotaHeld, quotaTotal: 100 },
    }
    controls.refresh.mockResolvedValue(state)
    return <WorkPause {...standard} {...matched} matched={matched} controls={controls}
      useAccount={select => select(state)} t={key => zh[key as AccountKey]} />
  }
  return { card, openFile, controls }
}

it.each([[0, 1], [-3, 3.000001]])('corrects an old quota notice while %s available and %s held', (available, held) => {
  const { card, openFile } = fixture('ACCOUNT_QUOTA')
  const view = render(card(0, 0))
  expect(screen.getByText(zh.pauseTitle)).toBeTruthy()
  expect(screen.getByText(/充值/u)).toBeTruthy()
  view.rerender(card(available, held))
  expect(screen.getByText(zh.pauseWaiting)).toBeTruthy()
  expect(screen.getByText(zh.pauseReserved)).toBeTruthy()
  expect(screen.queryByText(/充值|已用完|可发送/u)).toBeNull()
  expect(view.container.querySelector('details, summary, [aria-expanded]')).toBeNull()
  expect(screen.getByRole('status').textContent).not.toMatch(/查看进度|文件|result\.md|整理摘要|核对证据|搜索|工具操作/u)
  expect(openFile).not.toHaveBeenCalled()
  view.rerender(card(0.000001, 0))
  expect(screen.getByText(zh.pauseTitle)).toBeTruthy()
  expect(screen.getByText(zh.pauseResume)).toBeTruthy()
})

it('keeps actual exhaustion separate from a positive reserved balance', () => {
  const { card } = fixture('ACCOUNT_QUOTA')
  render(card(-3, 3))
  expect(screen.getByText(zh.pauseTitle)).toBeTruthy()
  expect(screen.getByText(/已用完/u)).toBeTruthy()
  expect(screen.queryByText(zh.pauseWaiting)).toBeNull()
})

it('keeps a read-only conflict notice even if an observed hold drops to zero', () => {
  const { card } = fixture('ACCOUNT_QUOTA_HELD')
  const view = render(card(20, 0))
  for (const snapshot of [card(20, 0), card(0, 20), card(1, 19), card(1, null), card(null, 0)]) {
    view.rerender(snapshot)
    expect(screen.getByText(zh.pauseWaiting)).toBeTruthy()
    expect(screen.queryByText(/充值|已用完|可发送/u)).toBeNull()
  }
  view.rerender(card(0.000001, 0))
  expect(screen.getByText(zh.pauseWaiting)).toBeTruthy()
  expect(screen.queryByText(zh.pauseResume)).toBeNull()
})

it('does not transfer hold evidence to a new account grant', () => {
  const { card } = fixture('ACCOUNT_QUOTA_HELD')
  const view = render(card(0, 5))
  view.rerender(card(5, 0, 2))
  expect(screen.getByText(zh.pauseWaiting)).toBeTruthy()
  expect(screen.queryByText(zh.pauseResume)).toBeNull()
})

it('recognizes an exhausted account after the gateway confirms the outcome', async () => {
  const { card, controls } = fixture('ACCOUNT_QUOTA_HELD', 12)
  const view = render(card(0, 5))
  const fresh = card(-1, 0)
  controls.checkQuota.mockResolvedValueOnce('empty')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeCheck })) })
  view.rerender(fresh)
  expect(screen.getByText(zh.resumeDebt)).toBeTruthy()
  expect(screen.queryByText(zh.resumeWaiting)).toBeNull()
  expect(controls.resume).not.toHaveBeenCalled()
})

it('only offers choices the current balance allows, without a progress drawer for a text-only reply', () => {
  const { card } = fixture('OUTPUT_LIMIT', 22)
  const view = render(card(80, 0))
  const buttons = () => screen.getAllByRole('button').map(button => button.textContent)
  expect(view.container.querySelector('details')).toBeNull()
  expect(buttons()).toEqual(['继续处理'])
  expect(screen.getByText(zh.resumeHint)).toBeTruthy()
  view.rerender(card(5, 0))
  expect(buttons()).toEqual(['用剩余额度继续', '去充值'])
  view.rerender(card(0, 0))
  expect(buttons()).toEqual(['去充值', '已充值，查额度'])
  expect(screen.getByText(zh.resumeEmpty)).toBeTruthy()
  expect(screen.queryByText(zh.resumeDebt)).toBeNull()
  view.rerender(card(0, 10))
  expect(screen.getByText(zh.resumeWaiting)).toBeTruthy()
  expect(buttons()).toEqual(['重新查询'])
  view.rerender(card(null, null))
  expect(screen.getByText(zh.resumeCheckFailed)).toBeTruthy()
  expect(buttons()).toEqual(['重新查询'])
})

it('offers a choice on low credit without asking the user to interpret a model failure', async () => {
  const { card, controls } = fixture('OUTPUT_LIMIT', 23)
  const pending = Promise.withResolvers<'accepted'>()
  controls.resume.mockReturnValue(pending.promise)
  render(card(2, 0))
  expect(screen.getByText(zh.resumeTitle)).toBeTruthy()
  expect(screen.getByText(zh.resumeLow)).toBeTruthy()
  expect(screen.queryByText(/截断|token|报错|精简|历史记录|<1/iu)).toBeNull()
  expect(screen.queryByRole('button', { name: zh.resumeAction })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: zh.topUp }))
  expect(controls.openTopUp).toHaveBeenCalledOnce()
  expect(controls.resume).not.toHaveBeenCalled()
  const proceed = screen.getByRole('button', { name: zh.resumeUseBalance })
  fireEvent.click(proceed)
  fireEvent.click(proceed)
  expect(screen.getByText(zh.resumeSending)).toBeTruthy()
  expect(proceed.hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('button', { name: zh.topUp }).hasAttribute('disabled')).toBe(true)
  expect(controls.resume).toHaveBeenCalledExactlyOnceWith('session-test', 23, expect.any(AbortSignal))
  await act(async () => { pending.resolve('accepted') })
  expect(screen.getByText(zh.resumeAccepted)).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.resumeUseBalance })).toBeNull()
})

it('keeps the work available after credit exhaustion and waits for confirmation after a top-up', async () => {
  const { card, controls, openFile } = fixture('ACCOUNT_QUOTA', 24)
  const view = render(card(-157, 0))
  expect(screen.getByText(zh.resumeDebt)).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.resumeAction })).toBeNull()
  expect(view.container.querySelector('details, summary, [aria-expanded]')).toBeNull()
  expect(screen.getByRole('status').textContent).not.toMatch(/查看进度|文件|result\.md|整理摘要|核对证据|搜索|工具操作/u)
  expect(openFile).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: zh.topUp }))
  const refreshed = card(85, 0)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeAfterTopUp })) })
  expect(controls.refresh).toHaveBeenCalledOnce()
  view.rerender(refreshed)
  expect(screen.getByText(zh.resumeHint)).toBeTruthy()
  expect(controls.resume).not.toHaveBeenCalled()
  controls.resume.mockResolvedValue('stale')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeAction })) })
  expect(screen.getByText(zh.resumeStale)).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.resumeAction })).toBeNull()
})

it('prioritizes checking again when the user already topped up and no credits are available yet', async () => {
  const { card, controls } = fixture('ACCOUNT_QUOTA', 24)
  const view = render(card(0, 0))
  const unchanged = card(0, 0)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeAfterTopUp })) })
  view.rerender(unchanged)
  expect(screen.getByText(zh.resumeStillEmpty)).toBeTruthy()
  expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual([zh.topUp, zh.resumeCheck])
  const available = card(80, 0)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeCheck })) })
  view.rerender(available)
  expect(screen.getByText(zh.resumeHint)).toBeTruthy()
  expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual([zh.resumeAction])
  expect(controls.refresh).toHaveBeenCalledTimes(2)
  expect(controls.openTopUp).not.toHaveBeenCalled()
  expect(controls.resume).not.toHaveBeenCalled()
})

it('rechecks unknown credit without assuming exhaustion or sending paid work', async () => {
  const { card, controls } = fixture('OUTPUT_LIMIT', 22)
  const view = render(card(null, null))
  const check = screen.getByRole('button', { name: zh.resumeCheck })
  await act(async () => { fireEvent.click(check) })
  expect(screen.getByText(zh.resumeCheckFailed)).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.topUp })).toBeNull()
  expect(screen.queryByRole('button', { name: zh.resumeAction })).toBeNull()
  const refreshed = card(53, 0)
  await act(async () => { fireEvent.click(check) })
  view.rerender(refreshed)
  expect(screen.getByText(zh.resumeHint)).toBeTruthy()
  expect(screen.queryByText(zh.resumeLow)).toBeNull()
  expect(controls.refresh).toHaveBeenCalledTimes(2)
  expect(controls.resume).not.toHaveBeenCalled()
})

it('prefers a fresh Host refusal to cached credits, then updates on returning from top-up', async () => {
  const { card, controls } = fixture('OUTPUT_LIMIT', 22)
  const view = render(card(53, 0))
  controls.resume.mockResolvedValueOnce('empty')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeAction })) })
  expect(screen.getByText(zh.resumeEmpty)).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.resumeAction })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: zh.topUp }))
  view.rerender(card(0, 0))
  expect(screen.getByRole('button', { name: zh.resumeAfterTopUp })).toBeTruthy()
  view.rerender(card(60, 0))
  expect(screen.getByRole('button', { name: zh.resumeAction })).toBeTruthy()
  expect(controls.resume).toHaveBeenCalledOnce()
})

it('does not request a top-up during a hold or retry automatically on release', async () => {
  const { card, controls } = fixture('ACCOUNT_QUOTA_HELD', 12)
  const view = render(card(40, 0))
  for (const snapshot of [card(40, 0), card(null, 10), card(0, 5)]) {
    view.rerender(snapshot)
    expect(screen.getByText(zh.resumeWaiting)).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.topUp })).toBeNull()
    expect(screen.queryByRole('button', { name: zh.resumeAction })).toBeNull()
  }
  const released = card(40, 0)
  view.rerender(released)
  expect(screen.queryByRole('button', { name: zh.resumeAction })).toBeNull()
  controls.checkQuota.mockResolvedValueOnce('ready')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeCheck })) })
  expect(controls.resume).not.toHaveBeenCalled()
  controls.resume.mockResolvedValue('waiting')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeAction })) })
  expect(screen.getByText(zh.resumeWaiting)).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.topUp })).toBeNull()
})

it('requires a confirmed release after refreshing an active reservation', async () => {
  const { card, controls } = fixture('ACCOUNT_QUOTA_HELD', 12)
  const view = render(card(0, 15))
  const held = card(10, 5)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeCheck })) })
  view.rerender(held)
  expect(screen.getByText(zh.resumeWaiting)).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.topUp })).toBeNull()
  expect(controls.resume).not.toHaveBeenCalled()
})

it('keeps an unconfirmed submission distinct from quota exhaustion and cancels a previous grant’s wait', async () => {
  const { card, controls } = fixture('OUTPUT_LIMIT', 2)
  const pending = Promise.withResolvers<'accepted'>()
  controls.resume.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('offline'))
  const view = render(card(10, 0))
  fireEvent.click(screen.getByRole('button', { name: zh.resumeAction }))
  view.rerender(card(20, 0, 2))
  expect(controls.resume.mock.calls[0]?.[2].aborted).toBe(true)
  await act(async () => { pending.resolve('accepted') })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeAction })) })
  expect(screen.getByText(zh.resumeUnconfirmed)).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.topUp })).toBeNull()
  expect(screen.queryByRole('button', { name: zh.resumeAction })).toBeNull()
  controls.refresh.mockRejectedValueOnce(new Error('offline'))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeCheck })) })
  expect(screen.getByText(zh.resumeCheckFailed)).toBeTruthy()
  expect(controls.resume).toHaveBeenCalledTimes(2)
})

it('has no continuation control on a read-only turn', () => {
  const { card } = fixture('OUTPUT_LIMIT')
  render(card(10, 0))
  expect(screen.getByText('已保留本轮进度')).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.resumeAction })).toBeNull()
})

it('posts only the selected session and turn to the Host, rejecting unexpected receipts', async () => {
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  send.mockResolvedValueOnce(Response.json({ status: 'empty' }))
    .mockResolvedValueOnce(Response.json({ status: 'unknown' }))
    .mockResolvedValueOnce(Response.json({ status: 'accepted' }, { status: 403 }))
  const signal = new AbortController().signal
  const request = () => continueWork('session-test' as SessionStandardProps['sessionId'], 23, signal)
  expect(await request()).toBe('empty')
  expect(send).toHaveBeenCalledExactlyOnceWith(new URL('api/qingclaw/continue', document.baseURI), {
    method: 'POST', headers: { 'content-type': 'application/json' }, cache: 'no-store', redirect: 'error',
    signal, body: JSON.stringify({ sessionId: 'session-test', turn: 23 }),
  })
  expect(await request()).toBe('unavailable')
  expect(await request()).toBe('unavailable')
})

it('checks the gateway before offering to spend a cached positive balance', async () => {
  const { card, controls } = fixture('ACCOUNT_QUOTA', 25)
  const view = render(card(0, 0))
  const updated = card(42, 0)
  controls.checkQuota.mockResolvedValueOnce('waiting')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeAfterTopUp })) })
  view.rerender(updated)
  expect(screen.getByText(zh.resumeWaiting)).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.topUp })).toBeNull()
  controls.checkQuota.mockResolvedValueOnce('ready')
  controls.refresh.mockRejectedValueOnce(new Error('offline'))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeCheck })) })
  expect(screen.getByRole('button', { name: zh.resumeAction })).toBeTruthy()
  expect(controls.resume).not.toHaveBeenCalled()
})

it('discards a late gateway result when the user switches accounts', async () => {
  const { card, controls } = fixture('ACCOUNT_QUOTA', 25)
  const view = render(card(0, 0))
  const pending = Promise.withResolvers<'ready'>()
  controls.checkQuota.mockReturnValueOnce(pending.promise)
  fireEvent.click(screen.getByRole('button', { name: zh.resumeAfterTopUp }))
  view.rerender(card(0, 0, 2))
  expect(controls.checkQuota.mock.calls[0]?.[0].aborted).toBe(true)
  await act(async () => { pending.resolve('ready') })
  expect(screen.queryByRole('button', { name: zh.resumeAction })).toBeNull()
  expect(controls.resume).not.toHaveBeenCalled()
})

it('rechecks a zero-hold conflict after reopening without spending on a profile refresh', async () => {
  const { card, controls } = fixture('ACCOUNT_QUOTA_HELD', 21)
  const view = render(card(50, 0))
  controls.checkQuota.mockResolvedValueOnce('unavailable').mockResolvedValueOnce('waiting').mockResolvedValueOnce('ready')
  for (const hint of [zh.resumeCheckFailed, zh.resumeWaiting, zh.resumeHint]) {
    const fresh = card(50, 0)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeCheck })) })
    view.rerender(fresh)
    expect(screen.getByText(hint)).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.topUp })).toBeNull()
  }
  expect(controls.checkQuota).toHaveBeenCalledTimes(3)
  expect(screen.getByRole('button', { name: zh.resumeAction })).toBeTruthy()
  expect(controls.resume).not.toHaveBeenCalled()
})

it.each(['probe', 'submission'])('retains a %s conflict across failures and unrelated balance refreshes', async (source) => {
  const { card, controls } = fixture('ACCOUNT_QUOTA', 45)
  const view = render(card(source === 'probe' ? 0 : 50, 0))
  if (source === 'probe') {
    const fresh = card(50, 0)
    controls.checkQuota.mockResolvedValueOnce('waiting')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeAfterTopUp })) })
    view.rerender(fresh)
  } else {
    controls.resume.mockResolvedValueOnce('waiting')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeAction })) })
  }
  expect(screen.getByText(zh.resumeWaiting)).toBeTruthy()
  for (const remaining of [0, 60, 80]) {
    const fresh = card(remaining, 0)
    controls.checkQuota.mockRejectedValueOnce(new Error('offline'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeCheck })) })
    view.rerender(fresh)
    expect(screen.getByText(zh.resumeCheckFailed)).toBeTruthy()
    view.rerender(card(80, 0))
    expect(screen.queryByRole('button', { name: zh.resumeAction })).toBeNull()
    expect(screen.queryByRole('button', { name: zh.topUp })).toBeNull()
  }
  if (source === 'probe') {
    const fresh = card(80, 0)
    controls.checkQuota.mockResolvedValueOnce('ready')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.resumeCheck })) })
    view.rerender(fresh)
    expect(controls.resume).not.toHaveBeenCalled()
  } else {
    view.rerender(card(80, 0, 2))
    expect(controls.resume).toHaveBeenCalledOnce()
  }
  expect(screen.getByRole('button', { name: zh.resumeAction })).toBeTruthy()
})
