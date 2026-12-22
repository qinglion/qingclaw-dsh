// @vitest-environment jsdom
/** The pause card retains completed work while the same account's credit status changes. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { TurnPauseOwnerProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { chatCreditMessages, zh, type AccountKey } from '../src/client/locales.ts'
import type { QuotaState } from '../src/client/quota-store.ts'
import { WorkPause } from '../src/client/WorkPause.tsx'

afterEach(cleanup)

function fixture(code: TurnPauseOwnerProps['code']) {
  const openFile = vi.fn()
  const matched: TurnPauseOwnerProps = {
    code, openFile,
    advice: chatCreditMessages.zh[code === 'ACCOUNT_QUOTA' ? 'message.failure.accountQuota' : 'message.failure.quotaHeld'],
    progress: {
      completed: 0, total: 0, files: ['sample/result.md'], fileCount: 1, tools: 1, readCount: 0, hasReply: true,
    },
  }
  const standard = {} as GlobalStandardProps & SessionStandardProps
  function card(quotaRemaining: number | null, quotaHeld: number | null, generation = 1) {
    const state: QuotaState = {
      generation, signedIn: true, topUpUrl: '', usageUrl: '',
      profile: { id: null, name: null, contact: null, quotaRemaining, quotaHeld },
    }
    return <WorkPause {...standard} {...matched} matched={matched} useAccount={select => select(state)} t={key => zh[key as AccountKey]} />
  }
  return { card, openFile }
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
  fireEvent.click(screen.getByRole('button', { name: 'result.md' }))
  expect(openFile).toHaveBeenCalledWith('sample/result.md')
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

it('requires an observed hold and a confirmed release before suggesting a manual retry', () => {
  const { card } = fixture('ACCOUNT_QUOTA_HELD')
  const view = render(card(20, 0))
  for (const snapshot of [card(20, 0), card(0, 20), card(1, 19), card(1, null), card(null, 0)]) {
    view.rerender(snapshot)
    expect(screen.getByText(zh.pauseWaiting)).toBeTruthy()
    expect(screen.queryByText(/充值|已用完|可发送/u)).toBeNull()
  }
  view.rerender(card(0.000001, 0))
  expect(screen.getByText(zh.pauseTitle)).toBeTruthy()
  expect(screen.getByText(zh.pauseResume)).toBeTruthy()
  expect(screen.queryByText(zh.pauseWaiting)).toBeNull()
})

it('does not transfer hold evidence to a new account grant', () => {
  const { card } = fixture('ACCOUNT_QUOTA_HELD')
  const view = render(card(0, 5))
  view.rerender(card(5, 0, 2))
  expect(screen.getByText(zh.pauseWaiting)).toBeTruthy()
  expect(screen.queryByText(zh.pauseResume)).toBeNull()
})

it('shows exhaustion only after a previous hold settles to zero or debt', () => {
  const { card } = fixture('ACCOUNT_QUOTA_HELD')
  const view = render(card(0, 5))
  for (const remaining of [0, -1]) {
    view.rerender(card(remaining, 0))
    expect(screen.getByText(zh.quotaBannerEmpty)).toBeTruthy()
    expect(screen.queryByText(zh.pauseWaiting)).toBeNull()
  }
})
