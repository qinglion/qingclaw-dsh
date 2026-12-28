import { expect, it } from 'vitest'
import { profile } from '../src/details.ts'

it.each([true, false, undefined, 'true', 1, null])('requires an explicit development invitation (%s)', (flag) => {
  const capabilities = { publish_plugins: true, manage_plugin_market: true, manage_users: true, desktop_develop_updates: flag }
  const result = profile({ email: '', role: 'admin', capabilities })
  expect(result.capabilities?.desktopDevelopUpdates === true).toBe(flag === true)
  expect(result.capabilities?.manageUsers).toBe(true)
})

it.each([undefined, null, '', 'https://example.test/avatar.png'])('projects Platform picture %s', (picture) => {
  expect(profile({ id: 'user', email: 'masked@example.test', id_profile: { name: 'User', picture } }).avatarUrl)
    .toBe(picture || null)
})

it('projects missing display fields and empty contact values as null', () => {
  expect(profile({ email: '' })).toEqual({ id: null, avatarUrl: null, name: null, contact: null })
  expect(profile({ email: '', id_profile: { name: '' } }).name).toBeNull()
})

it('projects the QingClaw WeChat identity used by the shared account menu', () => {
  expect(profile({
    id: 'qcu_qingclaw_user',
    email: '微信账号',
    id_profile: {
      name: '青狮微信用户',
      picture: 'https://thirdwx.qlogo.cn/mmopen/avatar/132',
    },
  })).toEqual({
    id: 'qcu_qingclaw_user',
    name: '青狮微信用户',
    contact: '微信账号',
    avatarUrl: 'https://thirdwx.qlogo.cn/mmopen/avatar/132',
  })
})

it('projects QingClaw role and market capabilities without leaking other user fields', () => {
  expect(profile({
    id: 'qcu_admin', email: 'masked@example.test', role: 'admin',
    capabilities: { publish_plugins: true, manage_plugin_market: true, manage_users: true }, ignored_secret: 'must-not-cross-the-client-boundary',
  })).toEqual({
    id: 'qcu_admin', name: null, contact: 'masked@example.test', avatarUrl: null,
    role: 'admin', capabilities: { publishPlugins: true, managePluginMarket: true, manageUsers: true },
  })
})

it('keeps task reservations separate from spendable credits and the recharge baseline', () => {
  expect(profile({ email: '', quota_remaining: -0.25, quota_held: 0.250001, quota_total: 100 }))
    .toMatchObject({ quotaRemaining: -0.25, quotaHeld: 0.250001, quotaTotal: 100 })
  expect(profile({ email: '', quota_held: 0 }).quotaHeld).toBe(0)
})

it('prefers signed availability over legacy quota projections and tolerates older responses', () => {
  expect(profile({ email: '', quota_remaining: null, quota_available: -3, quota_held: 12.5 }))
    .toMatchObject({ quotaRemaining: -3, quotaHeld: 12.5 })
  expect(profile({ email: '', quota_remaining: 0, quota_available: -3 }).quotaRemaining).toBe(-3)
  expect(profile({ email: '', quota_remaining: 8, quota_available: 'invalid' }).quotaRemaining).toBe(8)
})

it.each([undefined, null, -1, '1', NaN, Infinity, Number.MAX_VALUE])('ignores missing or invalid task reservations (%s)', (held) => {
  const account = profile({ email: '', quota_remaining: 50, quota_held: held })
  expect(account.quotaHeld).toBeUndefined()
  expect(account.quotaRemaining).toBe(50)
})
