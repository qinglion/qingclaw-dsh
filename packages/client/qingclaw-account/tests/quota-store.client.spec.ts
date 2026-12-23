import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { AccountDetails } from '@deepseek-ai/dsh-deepseek-account/types'
import type { SessionIdOf } from '@deepseek-ai/dsh-client-ui-slots/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createPauseVisibility, createQuotaStore } from '../src/client/quota-store.ts'

type ProfileResult = { ok: true; value: AccountDetails['profile'] | null }

function ready(quotaHeld: number): ProfileResult {
  const value = { id: null, name: null, contact: null, quotaRemaining: 50, quotaHeld }
  return { ok: true, value: { status: 'ready', value } }
}

function fixture() {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const getProfile = vi.fn<() => Promise<ProfileResult>>()
  ctx.provide('remote', { account: { getProfile } })
  ctx.provide('locale', new LocaleRuntime(ctx))
  const view = { status: 'credential-stored' as const, attempt: null, links: { usageUrl: '', topUpUrl: '' } }
  ctx.provide('accountUi', {
    getSnapshot: () => ({ view, failed: false }),
    clientMetadata: (locale: string) => ({ locale, version: '1.0.0', timezoneOffsetSeconds: 0 }),
  })
  return { getProfile, quota: createQuotaStore(ctx) }
}

it('yields only the current session banner until the last recovery card unmounts', () => {
  const pauses = createPauseVisibility()
  const here = 'here' as SessionIdOf
  const other = 'other' as SessionIdOf
  const close = pauses.showPause(here)
  const closeSecond = pauses.showPause(here)
  expect(pauses.getSnapshot().has(other)).toBe(false)
  close()
  expect(pauses.getSnapshot().has(here)).toBe(true)
  closeSecond()
  expect(pauses.getSnapshot().has(here)).toBe(false)
})

it('keeps balance refresh available after a failed first profile read on a stored grant', async () => {
  const { getProfile, quota } = fixture()
  getProfile.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(ready(0))
  await quota.refresh()
  expect(quota.getSnapshot()).toMatchObject({ signedIn: true, profile: undefined })
  await quota.refresh()
  expect(quota.getSnapshot().profile?.quotaRemaining).toBe(50)
})

it('reads the released hold when a usage update invalidates an outstanding profile read', async () => {
  const { getProfile, quota } = fixture()
  const pending = Promise.withResolvers<ProfileResult>()
  getProfile.mockResolvedValueOnce(ready(4)).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(ready(0))
  await quota.refresh()
  expect(quota.getSnapshot().profile?.quotaHeld).toBe(4)
  const updates = [quota.refresh(), quota.refresh(), quota.refresh()]
  expect(getProfile).toHaveBeenCalledTimes(2)
  pending.resolve({ ok: true, value: null })
  await Promise.all(updates)
  expect(getProfile).toHaveBeenCalledTimes(3)
  expect(quota.getSnapshot().profile).toMatchObject({ quotaRemaining: 50, quotaHeld: 0 })
})

it('shares valid reads and only retries a null profile once with a waiting refresh', async () => {
  const { getProfile, quota } = fixture()
  getProfile.mockResolvedValueOnce(ready(1.5)).mockResolvedValue({ ok: true, value: null })
  await Promise.all([quota.refresh(), quota.refresh()])
  expect(getProfile).toHaveBeenCalledTimes(1)
  await quota.refresh()
  expect(getProfile).toHaveBeenCalledTimes(2)
  await Promise.all([quota.refresh(), quota.refresh()])
  expect(getProfile).toHaveBeenCalledTimes(4)
  expect(quota.getSnapshot().profile?.quotaHeld).toBe(1.5)
})

it('discards an invalidated read and its waiting refresh after a grant change', async () => {
  const { getProfile, quota } = fixture()
  const pending = Promise.withResolvers<ProfileResult>()
  getProfile.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(ready(2))
  const previous = [quota.refresh(), quota.refresh()]
  quota.reset()
  await quota.refresh()
  pending.resolve({ ok: true, value: null })
  await Promise.all(previous)
  expect(getProfile).toHaveBeenCalledTimes(2)
  expect(quota.getSnapshot().profile?.quotaHeld).toBe(2)
})

it('ignores the previous grant when its retry completes after the next sign-in', async () => {
  const { getProfile, quota } = fixture()
  const started = Promise.withResolvers<undefined>()
  const pending = Promise.withResolvers<ProfileResult>()
  getProfile.mockResolvedValueOnce({ ok: true, value: null }).mockImplementationOnce(() => {
    started.resolve(undefined)
    return pending.promise
  }).mockResolvedValueOnce(ready(2))
  const previous = [quota.refresh(), quota.refresh()]
  await started.promise
  quota.reset()
  await quota.refresh()
  pending.resolve(ready(30))
  await Promise.all(previous)
  expect(quota.getSnapshot().profile?.quotaHeld).toBe(2)
})
