import type { AccountProfile, AccountUserId } from '@deepseek-ai/dsh-deepseek-account/types'
import { expect, it, vi } from 'vitest'
import { createRoleBindings } from '../src/client/account-ui.ts'

const admin: AccountProfile = { id: 'one' as AccountUserId, name: null, contact: null, role: 'admin' }

it('allows a late subscriber and revokes only the roles no longer held', () => {
  const roles = createRoleBindings()
  roles.update(admin)
  const closeAdmin = vi.fn()
  const closeCreator = vi.fn()
  const openAdmin = vi.fn(() => closeAdmin)
  const openCreator = vi.fn(() => closeCreator)
  const stopAdmin = roles.whenRole(['admin'], openAdmin)
  const stopCreator = roles.whenRole(['creator', 'admin'], openCreator)
  expect(openAdmin).toHaveBeenCalledOnce()
  expect(openCreator).toHaveBeenCalledOnce()
  roles.update(admin)
  roles.update({ ...admin, role: 'creator' })
  expect(openAdmin).toHaveBeenCalledOnce()
  expect(closeAdmin).toHaveBeenCalledOnce()
  expect(openCreator).toHaveBeenCalledOnce()
  expect(closeCreator).not.toHaveBeenCalled()
  roles.update({ ...admin, role: 'user' })
  expect(closeCreator).toHaveBeenCalledOnce()
  stopAdmin()
  stopCreator()
  roles.update(admin)
  expect(openAdmin).toHaveBeenCalledOnce()
  expect(openCreator).toHaveBeenCalledOnce()
})

it('aborts stale actions before cleanup when switching users or signing back into the same account', () => {
  const roles = createRoleBindings()
  const signals: AbortSignal[] = []
  const released: string[] = []
  const stop = roles.whenRole(['admin'], (id, signal) => {
    signals.push(signal)
    return () => { released.push(`${id}:${signal.aborted}`) }
  })
  const other = { ...admin, id: 'two' as AccountUserId }
  roles.update(admin)
  roles.update(other)
  expect(released).toEqual(['one:true'])
  roles.update()
  roles.update(other)
  expect(signals.map(signal => signal.aborted)).toEqual([true, true, false])
  stop()
  stop()
  expect(released).toEqual(['one:true', 'two:true', 'two:true'])
  expect(signals.every(signal => signal.aborted)).toBe(true)
})

it('withdraws privileged access on an unidentified profile or a missing role', () => {
  const roles = createRoleBindings()
  const close = vi.fn()
  const open = vi.fn(() => close)
  const stop = roles.whenRole(['admin'], open)
  roles.update(admin)
  roles.update({ ...admin, id: null })
  expect(close).toHaveBeenCalledOnce()
  roles.update(admin)
  roles.update({ ...admin, role: null })
  expect(close).toHaveBeenCalledTimes(2)
  expect(open).toHaveBeenCalledTimes(2)
  stop()
})
