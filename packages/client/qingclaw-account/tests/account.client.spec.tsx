// @vitest-environment jsdom
/** The QingClaw account page, its first-run prompt and their registrations. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, vi } from 'vitest'
import { usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import { ClientRoster, createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import type { GlobalStandardProps, SessionIdOf, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { InputZone } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { QuotaNoticeOwnerProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { QuotaState } from '../src/client/quota-store.ts'
import { AccountOnboardingPrompt } from '../src/client/AccountOnboardingPrompt.tsx'
import { AccountQuotaAction } from '../src/client/AccountQuotaAction.tsx'
import { AccountUsageAction } from '../src/client/AccountUsageAction.tsx'
import { AccountQuotaBanner, AccountQuotaNotice } from '../src/client/AccountQuotaBanner.tsx'
import { chatCreditMessages, zh } from '../src/client/locales.ts'
import { AccountSettingsSection, planTier } from '../src/client/AccountSettingsSection.tsx'
import { MediaSettingsSection } from '../src/client/MediaSettingsSection.tsx'
import { PlanChip } from '../src/client/PlanChip.tsx'
import { PlanExpiryBanner } from '../src/client/PlanExpiryBanner.tsx'
import { WorkPause } from '../src/client/WorkPause.tsx'
import * as platformPlugin from '@qinglion/dsh-client-ui-qingclaw-platform/client'
import platformManifest from '@qinglion/dsh-client-ui-qingclaw-platform/package.json' with { type: 'json' }
import * as plugin from '../src/client/index.ts'
import manifest from '../package.json' with { type: 'json' }

usePinnedBrowserLanguages('zh')

const roster = ClientRoster.of([
  ...webApp.rows,
  { name: platformManifest.name, inject: platformManifest.dsh.client.inject, immediately: false },
  { name: manifest.name, inject: manifest.dsh.client.inject, immediately: false },
])
const it = createClientTest({
  roster,
  provide: { [platformManifest.name]: platformPlugin, [manifest.name]: plugin },
})

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const signedOut: QuotaState = { generation: 0, signedIn: false, profile: undefined, topUpUrl: '', usageUrl: '' }
const signedIn: QuotaState = {
  generation: 1,
  signedIn: true,
  topUpUrl: 'https://qingclaw.test/top_up',
  usageUrl: 'https://qingclaw.test/usage',
  profile: {
    id: null, name: '林律师', contact: null, plan: 'pro', subscriptionActive: true,
    subscriptionEndsAt: '2026-12-31T00:00:00.000Z',
    quotaRemaining: 1200, quotaTotal: 5000, trialTokens: 300, topupTokens: 4700,
  },
}

/**
 * @param state - quota facts the page reads.
 * @param overrides - operation stubs to replace.
 * @returns props for the account page.
 */
function props(state: QuotaState, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    // The standard seats are framework-supplied; these specs drive the components directly.
    ...({} as GlobalStandardProps & SessionStandardProps),
    useAccount: <T,>(select: (value: QuotaState) => T): T => select(state),
    usePauses: <T,>(select: (sessions: ReadonlyMap<SessionIdOf, number>) => T): T => select(new Map()),
    t: (key: string) => key,
    signIn: vi.fn(async () => undefined),
    signOut: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    openTopUp: vi.fn(),
    openUsage: vi.fn(),
    openPricing: vi.fn(),
    hasRunningTasks: vi.fn(async () => false),
    // Sidebar footer owner prop, read by the offer shortcut.
    wide: true,
    // Composer owner props; these specs read neither of them.
    session: {} as InputZone['session'],
    input: {} as InputZone['input'],
    // Owner props the settings shell supplies to the page and the first-run prompt.
    close: vi.fn(),
    stepId: 'account',
    complete: vi.fn(),
    openSection: vi.fn(),
    ...overrides,
  }
}

it('registers the account page over the shipped one, the credit surfaces, and the desktop prompt', async ({ start }) => {
  vi.stubGlobal('dshDesktop', {})
  const c = await start()
  await waitFor(() => {
    expect(c.ctx.slots.entries('conversation.chat.turnTail').some(entry => entry.options.id === 'qingclaw-turn-ledger')).toBe(true)
    expect(c.ctx.slots.entries('conversation.chat.turn-pause')[0]?.component).toBe(WorkPause)
    expect(c.ctx.slots.entries('conversation.chat.output-pause')[0]?.component).toBe(WorkPause)
    expect(c.ctx.slots.entries('conversation.session.header.actions').some(entry => entry.options.id === 'qingclaw-session-ledger')).toBe(true)
    expect(c.ctx.slots.entries('conversation.input.dock').some(entry => entry.options.id === 'qingclaw-account-quota')).toBe(true)
    expect(c.ctx.slots.entries('conversation.input.dock').some(entry => entry.options.id === 'qingclaw-account-plan-expiry')).toBe(true)
    expect(c.ctx.slots.entries('conversation.hero.options').some(entry => entry.options.id === 'qingclaw-account-plan')).toBe(true)
  })
  expect(c.ctx.slots.entries('sidebar.footer.action').some(entry => entry.options.id === 'qingclaw-account-quota')).toBe(true)
  // The usage shortcut sits immediately after feedback in the footer row.
  const usage = c.ctx.slots.entries('sidebar.footer.action').find(entry => entry.options.id === 'qingclaw-account-usage')
  expect(usage?.options.order).toBe(41)
  expect(c.ctx.slots.entries('settings.section').some(entry => entry.options.id === 'qingclaw-usage')).toBe(true)
  const section = c.ctx.slots.entries('settings.section').filter(entry => entry.options.id === 'account')
  expect(c.ctx.slots.entries('settings.section').some(entry => entry.options.id === 'qingclaw-media')).toBe(true)
  expect(section.some(entry => entry.options.priority === -10)).toBe(true)
  expect(c.ctx.slots.entries('settings.onboarding').some(entry => entry.options.id === 'qingclaw-account-sign-in')).toBe(true)
}, 120_000)

it('keeps the first-run prompt out of a browser host', async ({ start }) => {
  const c = await start()
  await waitFor(() => { expect(c.ctx.slots.entries('sidebar.footer.action').length).toBeGreaterThan(0) })
  expect(c.ctx.slots.entries('settings.onboarding').some(entry => entry.options.id === 'qingclaw-account-sign-in')).toBe(false)
}, 120_000)

it('asks for a top-up only when QingClaw chat credits run out', async ({ start }) => {
  const client = await start()
  const t = client.ctx.locale.bind('chat')
  expect(t('message.failure.accountQuota')).toBe('青狮额度已用完，请充值后继续。充值时会先抵扣超出的额度。')
  expect(t('message.failure.quotaHeld')).toBe('青狮额度暂时被其他任务占用，请稍后重试。')
  expect(t('message.failure.quota')).toBe('额度不足。请前往对应模型提供商的充值页，然后重新发送。')
  for (const messages of Object.values(chatCreditMessages)) {
    expect(messages['message.failure.accountQuota']).toMatch(/青狮|QingClaw/u)
    expect(messages['message.failure.quotaHeld']).toMatch(/青狮|QingClaw/u)
  }
  await client.unload(manifest.name)
  expect(t('message.failure.accountQuota')).toBe(t('message.failure.quota'))
  expect(t('message.failure.quotaHeld')).toBe('额度暂被进行中的任务占用，请稍后重试。')
}, 120_000)

it('dismisses account quota notices without an overlay and leaves other providers to the notice chain', async ({ start }) => {
  vi.stubGlobal('dshDesktop', {})
  const c = await start()
  const [first] = c.ctx.slots.entries('shell.quota-notice')
  expect(first?.component).toBe(AccountQuotaNotice)
  expect(first?.inject?.()).toHaveProperty('refresh', expect.any(Function))
  const select = first!.select! as (owner: QuotaNoticeOwnerProps) => (() => void) | null
  const dismiss = vi.fn()
  const notice: QuotaNoticeOwnerProps = { code: 'ACCOUNT_QUOTA', message: 'balance', dismiss, keepOpen: vi.fn() }
  expect(select({ ...notice, code: 'QUOTA' })).toBeNull()
  const matched = select(notice)
  expect(matched).toBe(dismiss)

  const refresh = vi.fn(async () => undefined)
  const view = render(<AccountQuotaNotice matched={matched!} refresh={refresh} />)
  view.rerender(<AccountQuotaNotice matched={matched!} refresh={refresh} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(dismiss).toHaveBeenCalledOnce()
  expect(refresh).toHaveBeenCalledOnce()
}, 120_000)

it('opens the usage page from the footer shortcut only while signed in', () => {
  const openUsage = vi.fn()
  const out = render(<AccountUsageAction {...props(signedOut, { openUsage })} />)
  expect(screen.queryByRole('button')).toBeNull()
  out.unmount()

  render(<AccountUsageAction {...props(signedIn, { openUsage, t: (key: keyof typeof zh) => zh[key] })} />)
  fireEvent.click(screen.getByRole('button', { name: '用量账单与特惠' }))
  expect(openUsage).toHaveBeenCalledOnce()
})

it('asks for the account while signed out and shows credits and plan once signed in', () => {
  const out = render(<AccountSettingsSection {...props(signedOut)} />)
  fireEvent.click(screen.getByRole('button', { name: 'signIn' }))
  out.unmount()

  render(<AccountSettingsSection {...props(signedIn)} />)
  expect(screen.getByText('林律师')).toBeTruthy()
  expect(screen.getByText('1,200')).toBeTruthy()
  expect(screen.queryByText('5,000')).toBeNull()
  // The remaining credits are also broken down by grant and by purchase.
  expect(screen.getByText('300')).toBeTruthy()
  expect(screen.getByText('4,700')).toBeTruthy()
  // A dated paid plan shows its end date next to the tier.
  expect(screen.getByText('planEndsAt')).toBeTruthy()
})

it('confirms before signing out while a task still runs', async () => {
  const signOut = vi.fn(async () => undefined)
  render(<AccountSettingsSection {...props(signedIn, { signOut, hasRunningTasks: vi.fn(async () => true) })} />)
  fireEvent.click(screen.getByRole('button', { name: 'signOut' }))
  await screen.findByText('signOutConfirm')
  expect(signOut).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'signOutConfirmAction' }))
  await waitFor(() => { expect(signOut).toHaveBeenCalledOnce() })
})

it('signs out directly when no task runs, and treats an unreadable answer as running', async () => {
  const signOut = vi.fn(async () => undefined)
  const first = render(<AccountSettingsSection {...props(signedIn, { signOut })} />)
  fireEvent.click(screen.getByRole('button', { name: 'signOut' }))
  await waitFor(() => { expect(signOut).toHaveBeenCalledOnce() })
  first.unmount()

  render(<AccountSettingsSection {...props(signedIn, {
    signOut, hasRunningTasks: vi.fn(async () => { throw new Error('unreadable') }),
  })} />)
  fireEvent.click(screen.getByRole('button', { name: 'signOut' }))
  await screen.findByText('signOutConfirm')
})

it('completes the first-run prompt once the account is signed in', () => {
  const complete = vi.fn()
  const out = render(<AccountOnboardingPrompt {...props(signedIn, { complete })} />)
  expect(complete).toHaveBeenCalled()
  out.unmount()
  render(<AccountOnboardingPrompt {...props(signedOut, { complete })} />)
  expect(complete).toHaveBeenCalledTimes(1)
})

it('reads an inactive paid plan as the free tier', () => {
  expect(planTier('pro', false)).toBe('free')
  expect(planTier('team', true)).toBe('team')
  expect(planTier(null, true)).toBeUndefined()
})
const DAY_MS = 86_400_000
/** ISO date the given number of days from now. */
const inDays = (days: number): string => new Date(Date.now() + days * DAY_MS).toISOString()
/** Signed-in profile with the plan fields under test replaced. */
const planProfile = (overrides: Partial<NonNullable<QuotaState['profile']>>): QuotaState['profile'] => ({
  ...(signedIn.profile as NonNullable<QuotaState['profile']>),
  ...overrides,
})

it('keeps the balance ring stable through overlapping reservations and changes it only on settlement', () => {
  function view(quotaRemaining: number, quotaHeld: number) {
    const state = { ...signedIn, profile: planProfile({ quotaRemaining, quotaHeld, quotaTotal: 100 }) }
    return <AccountQuotaAction {...props(state)} />
  }
  const ring = render(view(100, 0))
  for (const [available, held, expected] of [
    [91, 9, 100], [97, 3, 100], [93, 7, 100], [88, 12, 100], [92, 8, 100],
    [0, 100, 100], [10, 90, 100], [5, 90, 95], [-45, 90, 45], [45, 0, 45],
  ] as const) {
    ring.rerender(view(available, held))
    const anchor = screen.getByRole('button', { name: `quotaBalance · ${expected}%` })
    expect(anchor.querySelector('circle[pathLength]')?.getAttribute('stroke-dasharray')).toBe(`${expected} 100`)
  }
})

it('does not infer a balance from a reservation alone', () => {
  const profile = planProfile({ quotaRemaining: null, quotaHeld: 90 })
  render(<AccountSettingsSection {...props({ ...signedIn, profile })} />)
  expect(screen.getByText('quotaBalance').nextElementSibling?.textContent).toBe('quotaUnknown')
  expect(screen.getByText('quotaHeld').nextElementSibling?.textContent).toBe('90')
})

it('shows the balance, available credits and active reservations without a fourth total', () => {
  const state = { ...signedIn, profile: planProfile({ quotaRemaining: -0.25, quotaHeld: 12.500001 }) }
  const checkDetails = () => {
    expect(screen.getByText('quotaRemaining').nextElementSibling?.textContent).toBe('0')
    expect(screen.getByText('quotaHeld').nextElementSibling?.textContent).toBe('13')
    const balance = screen.getByText('quotaBalance')
    expect(balance.nextElementSibling?.textContent).toBe('12')
    expect(balance.closest('dl')?.querySelectorAll('dt')).toHaveLength(3)
    expect(screen.queryByText('quotaTotal')).toBeNull()
  }
  const settings = render(<AccountSettingsSection {...props(state)} />)
  checkDetails()
  settings.unmount()

  const menu = render(<AccountQuotaAction {...props(state)} />)
  fireEvent.click(screen.getByRole('button', { name: 'quotaBalance · 12' }))
  checkDetails()
  menu.rerender(<AccountQuotaAction {...props({ ...signedIn, profile: planProfile({ quotaRemaining: 0, quotaHeld: 0.000001 }) })} />)
  expect(screen.getByText('quotaHeld').nextElementSibling?.textContent).toBe('<1')
  menu.rerender(<AccountQuotaAction {...props({ ...signedIn, profile: planProfile({ quotaHeld: 0 }) })} />)
  expect(screen.queryByText('quotaHeld')).toBeNull()
  expect(screen.queryByText('quotaRemaining')).toBeNull()
  expect(screen.getByText('quotaBalance').nextElementSibling?.textContent).toBe('1,200')
  expect(screen.queryByText('quotaTotal')).toBeNull()
})

it('keeps tiny credits and debt distinct from zero in the menu, account and warning', () => {
  for (const quotaRemaining of [0.000001, -0.000001]) {
    const state = { ...signedIn, profile: planProfile({ quotaRemaining, quotaHeld: 0 }) }
    const amount = quotaRemaining > 0 ? '<1' : '-0.000001'
    const settings = render(<AccountSettingsSection {...props(state)} />)
    expect(screen.getByText('quotaBalance').nextElementSibling?.textContent).toBe(amount)
    settings.unmount()
    const menu = render(<AccountQuotaAction {...props(state)} />)
    fireEvent.click(screen.getByRole('button', { name: `quotaBalance · ${amount}` }))
    expect(screen.getByText('quotaBalance').nextElementSibling?.textContent).toBe(amount)
    menu.unmount()
    const banner = render(<AccountQuotaBanner {...props(state)} />)
    if (quotaRemaining > 0) {
      expect(screen.getByText('quotaBannerAlmostEmpty')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'quotaBannerAction' })).toBeTruthy()
    } else {
      expect(screen.getByText('quotaBannerEmpty')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'quotaBannerAction' })).toBeTruthy()
    }
    banner.unmount()
  }
})

it('does not show a recharge banner for credits that are temporarily reserved', () => {
  const view = render(<AccountQuotaBanner {...props({
    ...signedIn, profile: planProfile({ quotaRemaining: 0, quotaHeld: 0.000001 }),
  })} />)
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
  view.rerender(<AccountQuotaBanner {...props({ ...signedIn, profile: planProfile({ quotaRemaining: 0, quotaHeld: 0 }) })} />)
  expect(screen.getByRole('button', { name: 'quotaBannerAction' })).toBeTruthy()
})

it('shows the plan tier in the New Session row and opens pricing', () => {
  for (const [label, profile] of [
    ['planChipFree', planProfile({ plan: 'free' })],
    ['planPro', planProfile({ plan: 'pro', subscriptionEndsAt: inDays(30) })],
    ['planChipExpiring', planProfile({ plan: 'pro', subscriptionEndsAt: inDays(5) })],
    ['planChipExpired', planProfile({ plan: 'pro', subscriptionEndsAt: inDays(-1) })],
  ] as const) {
    const openPricing = vi.fn()
    const chip = render(<PlanChip {...props({ ...signedIn, profile }, { openPricing })} />)
    fireEvent.click(screen.getByRole('button', { name: label }))
    expect(openPricing).toHaveBeenCalledOnce()
    chip.unmount()
  }

  // A team account reads as a plain label: there is nothing to sell it.
  const team = render(<PlanChip {...props({ ...signedIn, profile: planProfile({ plan: 'team' }) })} />)
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.getByText('planTeam')).toBeTruthy()
  team.unmount()

  for (const state of [signedOut, { ...signedIn, profile: planProfile({ plan: 'unknown' }) }]) {
    const hidden = render(<PlanChip {...props(state)} />)
    expect(hidden.container.firstChild).toBeNull()
    hidden.unmount()
  }
})

it('warns before the professional term ends and after it lapses', () => {
  const openPricing = vi.fn()
  const expiring = render(<PlanExpiryBanner {...props({
    ...signedIn,
    profile: planProfile({ plan: 'pro', subscriptionEndsAt: inDays(5), quotaRemaining: 4000 }),
  }, { openPricing })} />)
  expect(screen.getByText('planBannerExpiring')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'planBannerAction' }))
  expect(openPricing).toHaveBeenCalledOnce()
  expiring.unmount()

  const expired = render(<PlanExpiryBanner {...props({
    ...signedIn,
    profile: planProfile({ plan: 'pro', subscriptionEndsAt: inDays(-1), quotaRemaining: 4000 }),
  })} />)
  expect(screen.getByText('planBannerExpired')).toBeTruthy()
  expired.unmount()

  // The credit bar owns the composer notice, so the licence notice stays out.
  const suppressed = render(<PlanExpiryBanner {...props({
    ...signedIn,
    profile: planProfile({ plan: 'pro', subscriptionEndsAt: inDays(5), quotaRemaining: 0 }),
  })} />)
  expect(suppressed.container.textContent).toBe('')
  suppressed.unmount()

  for (const state of [
    { ...signedIn, profile: planProfile({ plan: 'pro', subscriptionEndsAt: inDays(30) }) },
    { ...signedIn, profile: planProfile({ plan: 'free' }) },
    signedOut,
  ]) {
    const quiet = render(<PlanExpiryBanner {...props(state)} />)
    expect(quiet.container.textContent).toBe('')
    quiet.unmount()
  }
})
it('offers a top-up on low balances as well as exhausted balances', () => {
  const openTopUp = vi.fn()
  const empty = render(<AccountQuotaBanner {...props({
    ...signedIn,
    profile: planProfile({ quotaRemaining: 0 }),
  }, { openTopUp })} t={key => key === 'quotaBannerEmpty' || key === 'quotaBannerAction' ? zh[key] : key} />)
  expect(within(screen.getByRole('status')).getByText('青狮额度已用完，第三方模型仍可用。')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '去充值' }))
  expect(openTopUp).toHaveBeenCalledOnce()
  empty.unmount()

  const low = render(<AccountQuotaBanner {...props({
    ...signedIn, profile: planProfile({ quotaRemaining: 10, quotaHeld: 40, quotaTotal: 1000 }),
  }, { openTopUp })} />)
  expect(screen.getByText('quotaBannerLow')).toBeTruthy()
  expect(screen.queryByText('quotaBannerEmpty')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'quotaBannerAction' }))
  expect(openTopUp).toHaveBeenCalledTimes(2)
  low.unmount()

  for (const quotaRemaining of [50.000001, 400]) {
    const funded = render(<AccountQuotaBanner {...props({
      ...signedIn,
      profile: planProfile({ quotaRemaining, quotaTotal: 1000 }),
    })} />)
    expect(funded.container.textContent).toBe('')
    expect(screen.queryByRole('button')).toBeNull()
    funded.unmount()
  }
})

it('preserves media catalog messages and falls back to HTTP status for malformed errors', async () => {
  const send = vi.fn(async (url: URL) => {
    switch (url.searchParams.get('kind')) {
      case 'image': return Response.json({ error: 'Catalog unavailable' }, { status: 422 })
      case 'video': return Response.json({ error: { code: 'busy' } }, { status: 503 })
      default: return new Response('Bad Gateway', { status: 502 })
    }
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  render(<MediaSettingsSection {...props(signedIn)} />)
  await waitFor(() => {
    expect(screen.getAllByRole('alert').map(node => node.textContent)).toEqual(['Catalog unavailable', 'HTTP 503', 'HTTP 502'])
  })
})

it('discards the signed-out catalog and keeps the current controls during an ordinary profile refresh', async () => {
  const send = vi.fn(async () => Response.json({ selected: 'model', models: [{ id: 'model' }] }))
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  const view = render(<MediaSettingsSection {...props(signedOut)} />)
  expect(send).not.toHaveBeenCalled()
  expect(screen.getByText('signedOutHint')).toBeTruthy()
  view.rerender(<MediaSettingsSection {...props(signedIn)} />)
  await waitFor(() => { expect(screen.getByLabelText<HTMLSelectElement>('image').value).toBe('model') })
  const field = screen.getByLabelText('image')
  field.focus()
  view.rerender(<MediaSettingsSection {...props({ ...signedIn, topUpUrl: 'https://qingclaw.test/changed' })} />)
  expect(document.activeElement).toBe(field)
  expect(send).toHaveBeenCalledTimes(3)
  view.rerender(<MediaSettingsSection {...props({ ...signedOut, generation: 2 })} />)
  expect(screen.queryAllByRole('combobox')).toHaveLength(0)
  expect(screen.queryAllByText('model')).toHaveLength(0)
  expect(send).toHaveBeenCalledTimes(3)
})

it.each(['http', 'transport'])('keeps the previous media choice and lets the user retry a failed %s save', async (failure) => {
  const first = Promise.withResolvers<Response>()
  const retry = Promise.withResolvers<Response>()
  const writes: RequestInit['body'][] = []
  const models = [{ id: 'old' }, { id: 'new' }]
  const send = vi.fn(async (url: URL, init: RequestInit) => {
    if (url.searchParams.get('kind') !== 'image') return Response.json({ selected: 'other', models: [{ id: 'other' }] })
    if (init.method !== 'POST') return Response.json({ selected: 'old', models })
    writes.push(init.body)
    return writes.length === 1 ? first.promise : retry.promise
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  render(<MediaSettingsSection {...props(signedIn)} />)
  const field = screen.getByLabelText<HTMLSelectElement>('image')
  await within(field).findByRole('option', { name: 'new' })
  fireEvent.change(field, { target: { value: 'new' } })
  expect(field.disabled).toBe(true)
  expect(screen.getByLabelText<HTMLSelectElement>('video').disabled).toBe(false)
  if (failure === 'http') first.resolve(Response.json({ error: 'Choice rejected' }, { status: 422 }))
  else first.reject('Transport offline')
  expect((await screen.findByRole('alert')).textContent).toBe(failure === 'http' ? 'Choice rejected' : 'Transport offline')
  expect(field.value).toBe('old')
  expect(field.disabled).toBe(false)
  fireEvent.change(field, { target: { value: 'new' } })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(field.disabled).toBe(true)
  expect(writes).toEqual([JSON.stringify({ id: 'new' }), JSON.stringify({ id: 'new' })])
  await act(async () => {
    retry.resolve(Response.json({ selected: 'new', models }))
    await retry.promise
  })
  expect(field.value).toBe('new')
  expect(field.disabled).toBe(false)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByLabelText<HTMLSelectElement>('video').value).toBe('other')
})

it.each(['replacement', 'refresh'])('ignores a late media save failure while a new save is pending after %s', async (action) => {
  const late = Promise.withResolvers<Response>()
  const current = Promise.withResolvers<Response>()
  const writes: RequestInit[] = []
  let choice = 'original'
  const send = vi.fn(async (url: URL, init: RequestInit) => {
    if (url.searchParams.get('kind') !== 'image') return Response.json({ selected: '', models: [] })
    if (init.method !== 'POST') return Response.json({ selected: choice, models: [{ id: choice }, { id: 'alternate' }] })
    writes.push(init)
    return writes.length === 1 ? late.promise : current.promise
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  const view = render(<MediaSettingsSection {...props(signedIn)} />)
  const image = () => screen.getByLabelText<HTMLSelectElement>('image')
  await screen.findByRole('option', { name: 'original' })
  fireEvent.change(image(), { target: { value: 'alternate' } })
  expect(writes[0]?.signal?.aborted).toBe(false)
  choice = 'latest'
  if (action === 'replacement') view.rerender(<MediaSettingsSection {...props({ ...signedIn, generation: 2 })} />)
  else fireEvent.click(screen.getByRole('button', { name: 'refresh' }))
  await screen.findByRole('option', { name: 'latest' })
  expect(writes[0]?.signal?.aborted).toBe(true)
  expect(image().disabled).toBe(false)
  fireEvent.change(image(), { target: { value: 'alternate' } })
  expect(writes).toHaveLength(2)
  await act(async () => {
    late.resolve(Response.json({ error: 'Stale failure' }, { status: 409 }))
    await late.promise
  })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(image().value).toBe('latest')
  expect(image().disabled).toBe(true)
  expect(writes[1]?.signal?.aborted).toBe(false)
  await act(async () => {
    current.resolve(Response.json({ selected: 'alternate', models: [{ id: 'alternate' }] }))
    await current.promise
  })
  expect(image().value).toBe('alternate')
  expect(image().disabled).toBe(false)
  expect(screen.queryByRole('alert')).toBeNull()
})

it('clears a catalog transport error on refresh and ignores a late failure from the old lookup', async () => {
  const late = Promise.withResolvers<Response>()
  const failed = Promise.withResolvers<Response>()
  let refreshed = false
  const send = vi.fn(async (url: URL) => {
    const kind = url.searchParams.get('kind')
    if (!refreshed && kind === 'image') return failed.promise
    if (!refreshed && kind === 'video') return late.promise
    return Response.json({ selected: kind, models: [{ id: kind }] })
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  render(<MediaSettingsSection {...props(signedIn)} />)
  failed.reject('Catalog offline')
  expect((await screen.findByRole('alert')).textContent).toBe('Catalog offline')
  expect(screen.getByLabelText<HTMLSelectElement>('image').disabled).toBe(true)
  refreshed = true
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }))
  await screen.findByRole('option', { name: 'video' })
  await act(async () => {
    late.resolve(Response.json({ error: 'Obsolete catalog error' }, { status: 503 }))
    await late.promise
  })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByLabelText<HTMLSelectElement>('image').value).toBe('image')
  expect(screen.getByLabelText<HTMLSelectElement>('video').value).toBe('video')
})

it('can clear a removed choice in an otherwise empty catalog using browser fetch', async () => {
  const send = vi.fn(async (url: URL, init: RequestInit) => {
    const kind = url.searchParams.get('kind')
    if (kind === 'video') return Response.json({ selected: '', models: [{ id: 'v', display_name: 'Video', provider: 'Studio' }] })
    const selected = kind === 'image' && init.method === 'GET' ? 'removed' : ''
    return Response.json({ selected, models: [] })
  })
  vi.stubGlobal('__DSH_TRANSPORT__', undefined)
  vi.stubGlobal('fetch', send)
  render(<MediaSettingsSection {...props(signedIn)} />)
  const image = screen.getByLabelText<HTMLSelectElement>('image')
  const removed = await within(image).findByRole('option', { name: 'removed · mediaRemoved' })
  expect(removed.hasAttribute('disabled')).toBe(true)
  expect(image.value).toBe('removed')
  expect(image.disabled).toBe(false)
  expect(within(image).getByRole('option', { name: 'mediaEmpty' })).toBeTruthy()
  expect(screen.getByLabelText<HTMLSelectElement>('audio').disabled).toBe(true)
  expect(screen.getByRole('option', { name: 'mediaDefault · Video' })).toBeTruthy()
  expect(screen.getByRole('option', { name: 'Video · Studio' })).toBeTruthy()
  fireEvent.change(image, { target: { value: '' } })
  await waitFor(() => { expect(image.value).toBe('') })
  expect(image.disabled).toBe(true)
  expect(screen.queryByText('removed · mediaRemoved')).toBeNull()
  expect(send.mock.calls.filter(([, init]) => init.method === 'POST')
    .map(([url, init]) => [url.searchParams.get('kind'), init.body])).toEqual([['image', JSON.stringify({ id: '' })]])
})

it.each(['replacement', 'refresh', 'unmount', 'logout'])('retires a pending media choice on %s', async (action) => {
  let name = 'original'
  let writes = 0
  let pending: AbortSignal | undefined
  const late = Promise.withResolvers<Response>()
  const send = vi.fn(async (url: URL, init: RequestInit) => {
    if (init.method === 'POST') {
      writes++
      pending = init.signal ?? undefined
      return late.promise
    }
    const model = url.searchParams.get('kind')! + '-' + name
    return Response.json({ selected: model, models: [{ id: model }, { id: 'alternate' }] })
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  const view = render(<MediaSettingsSection {...props(signedIn)} />)
  const field = () => screen.getByLabelText<HTMLSelectElement>('image')
  await screen.findByRole('option', { name: 'image-original' })
  fireEvent.change(field(), { target: { value: 'alternate' } })
  expect(writes).toBe(1)
  name = 'latest'
  if (action === 'unmount') view.unmount()
  if (action === 'logout') view.rerender(<MediaSettingsSection {...props({ ...signedOut, generation: 2 })} />)
  if (action === 'replacement') view.rerender(<MediaSettingsSection {...props({ ...signedIn, generation: 2 })} />)
  if (action === 'refresh') fireEvent.click(screen.getByRole('button', { name: 'refresh' }))
  if (action === 'replacement' || action === 'refresh') await screen.findByRole('option', { name: 'image-latest' })
  await act(async () => {
    late.resolve(Response.json({ selected: 'image-stale', models: [{ id: 'image-stale' }] }))
    await late.promise
  })
  expect(screen.queryByText('image-stale')).toBeNull()
  expect(screen.queryByText('image-original')).toBeNull()
  expect(pending?.aborted).toBe(true)
  expect(writes).toBe(1)
  if (action === 'replacement' || action === 'refresh') {
    expect(field().value).toBe('image-latest')
    expect(field().disabled).toBe(false)
  }
})

it('only displays the new login catalog when the previous image lookup finishes last', async () => {
  const late = Promise.withResolvers<Response>()
  let reads = 0
  const send = vi.fn(async (url: URL) => {
    const kind = url.searchParams.get('kind')!
    if (kind === 'image' && !reads++) return late.promise
    return Response.json({ selected: '', models: [{ id: kind + '-current' }] })
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  const view = render(<MediaSettingsSection {...props(signedIn)} />)
  view.rerender(<MediaSettingsSection {...props({ ...signedIn, generation: 2 })} />)
  await act(async () => {
    late.resolve(Response.json({ selected: 'earlier', models: [{ id: 'earlier' }] }))
    await late.promise
  })
  await screen.findByRole('option', { name: 'image-current' })
  expect(screen.queryByText('earlier')).toBeNull()
  expect(reads).toBe(2)
})

it('saves a media choice independently and reads it back when settings reopens', async () => {
  const preferences = new Map<string, string>()
  const send = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.pathname).toBe('/api/qingclaw-media/models')
    const kind = url.searchParams.get('kind')!
    if (init.method === 'POST') {
      const body = JSON.parse(init.body as string) as { id: string }
      preferences.set(kind, body.id)
    }
    return Response.json({ selected: preferences.get(kind) ?? '', models: [
      { id: kind + '-a', default: true }, { id: kind + '-b' },
    ] })
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  const first = render(<MediaSettingsSection {...props(signedIn)} />)
  await screen.findByRole('option', { name: 'video-b' })
  fireEvent.change(screen.getByLabelText('video'), { target: { value: 'video-b' } })
  await waitFor(() => { expect(preferences.get('video')).toBe('video-b') })
  first.unmount()
  render(<MediaSettingsSection {...props(signedIn)} />)
  await screen.findByRole('option', { name: 'video-b' })
  expect(screen.getByLabelText<HTMLSelectElement>('video').value).toBe('video-b')
  expect(screen.getByLabelText<HTMLSelectElement>('image').value).toBe('')
})

it.each([
  [0, '0'], [0.499999, '<1'], [0.5, '1'], [999.5, '1,000'], [-0.499999, '-0.499999'], [-0.5, '-1'], [-1.5, '-2'],
] as const)('displays a balance of %s as %s without hiding the sign', (quotaRemaining, display) => {
  const state = { ...signedIn, profile: planProfile({ quotaRemaining, quotaHeld: 0 }) }
  render(<AccountSettingsSection {...props(state)} />)
  expect(screen.getByText('quotaBalance').nextElementSibling?.textContent).toBe(display)
})
