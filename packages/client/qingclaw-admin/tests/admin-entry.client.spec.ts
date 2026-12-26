// @vitest-environment jsdom
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { ok } from '@deepseek-ai/dsh-remote-mock'
import { ClientRoster, createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import type { AccountDetails, AccountUserId, AccountView } from '@deepseek-ai/dsh-deepseek-account/types'
import * as adminPlugin from '../src/client/index.ts'
import manifest from '../package.json' with { type: 'json' }

const roster = ClientRoster.of([...webApp.rows, { name: manifest.name, inject: manifest.dsh.client.inject, immediately: false }])
const it = createClientTest({ roster, provide: { [manifest.name]: adminPlugin } })
beforeEach(() => { vi.stubEnv('DSH_CLIENT_VERSION', '0.0.0-test') })
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })
const signedOut: AccountView = {
  status: 'signed-out', attempt: null,
  links: { usageUrl: 'https://qingclaw.test/usage', topUpUrl: 'https://qingclaw.test/top_up' },
}
const signedIn: AccountView = { ...signedOut, status: 'credential-stored' }

it('registers the admin section only for an administrator and removes it on sign-out', async ({ start }) => {
  const c = await start()
  const admin: AccountDetails['profile'] = {
    status: 'ready',
    value: {
      id: 'admin-user' as AccountUserId, name: 'Admin', contact: null,
      role: 'admin',
    },
  }
  c.mock.remote.account.getProfile.mockResolvedValue(ok(admin))

  c.mock.streams.push('account/watch', { type: 'snapshot', state: signedIn })
  await vi.waitFor(() => {
    expect(c.ctx.slots.entries('main').find(entry => entry.options.key === 'qingclaw-admin')).toBeDefined()
  })
  expect(c.mock.remote.account.getProfile).toHaveBeenCalledOnce()
  const entry = c.ctx.slots.entries('main').find(candidate => candidate.options.key === 'qingclaw-admin')!
  expect(entry.inject?.()).toEqual({ role: 'admin', userId: 'admin-user' })
  const panellist = c.ctx.slots.entries('sidebar.panellist').find(row => row.options.id === 'qingclaw-admin')
  expect(panellist?.options.order).toBe(-18)
  expect(panellist?.locale).toBe('qingclaw.admin')
  expect(c.ctx.slots.entries('settings.section').some(row => row.options.id === 'qingclaw-admin')).toBe(false)

  c.mock.streams.push('account/watch', { type: 'credentials-changed', state: signedOut })
  await vi.waitFor(() => {
    expect(c.ctx.slots.entries('main').some(candidate => candidate.options.key === 'qingclaw-admin')).toBe(false)
    expect(c.ctx.slots.entries('sidebar.panellist').some(row => row.options.id === 'qingclaw-admin')).toBe(false)
  })
}, 120_000)

it('leaves Web remote connection settings available without the native phone action', async ({ start }) => {
  const c = await start()
  expect(c.ctx.slots.entries('sidebar.footer.action').some(row => row.options.id === 'qingclaw-connect-phone')).toBe(false)
  expect(c.ctx.slots.entries('settings.section').filter(row => row.options.id === 'remote-connection')).toHaveLength(1)
}, 120_000)

it('keeps native phone pairing available to ordinary users alongside their account', async ({ start }) => {
  const open = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('dshDesktop', { mobilePairing: { open } })
  const c = await start()
  c.mock.remote.account.getProfile.mockResolvedValue(ok({
    status: 'ready',
    value: { id: 'ordinary-user' as AccountUserId, name: 'User', contact: null, role: 'user' },
  }))
  c.mock.streams.push('account/watch', { type: 'snapshot', state: signedIn })
  await vi.waitFor(() => { expect(c.mock.remote.account.getProfile).toHaveBeenCalled() })
  expect(c.ctx.slots.entries('settings.section').some(row => row.options.id === 'remote-connection')).toBe(false)
  const actions = c.ctx.slots.entries('sidebar.footer.action').filter(row => row.options.id === 'qingclaw-connect-phone')
  expect(actions).toHaveLength(1)
  const [entry] = actions
  expect(entry?.options.order).toBe(20)
  await (entry?.inject?.() as { openPairing(): Promise<void> }).openPairing()
  expect(open).toHaveBeenCalledOnce()
  expect(c.ctx.slots.entries('main').some(entry => entry.options.key === 'qingclaw-admin')).toBe(false)
  expect(c.ctx.slots.entries('sidebar.panellist').some(entry => entry.options.id === 'qingclaw-admin')).toBe(false)
}, 120_000)

it('keeps the administration panel out of a creator account', async ({ start }) => {
  const c = await start()
  c.mock.remote.account.getProfile.mockResolvedValue(ok({
    status: 'ready',
    value: { id: 'creator' as AccountUserId, name: null, contact: null, role: 'creator' },
  }))
  c.mock.streams.push('account/watch', { type: 'snapshot', state: signedIn })
  await vi.waitFor(() => {
    expect(c.mock.remote.account.getProfile).toHaveBeenCalled()
    expect(c.ctx.slots.entries('main').some(candidate => candidate.options.key === 'qingclaw-admin')).toBe(false)
  })
}, 120_000)
