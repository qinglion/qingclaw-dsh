/**
 * PluginHubRuntime publishes one ordered snapshot, rejects duplicate ids, rides
 * the contributor's fiber for disposal, and dispatches rows for a conversation.
 * The snapshot identity stays stable while nothing changes, which is what the
 * bound selector hook relies on.
 */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import type { PluginHubItem } from '../src/client/contract.ts'
import { PluginHubRuntime } from '../src/client/service.ts'

/** One row with a recorded action. */
function row(id: string, order?: number): PluginHubItem {
  return { id, ...order === undefined ? {} : { order }, label: () => id, run: vi.fn() }
}

/** Boot the registry on a bare context. */
async function boot(): Promise<{ ctx: Context; hub: PluginHubRuntime }> {
  const ctx = new Context()
  const fiber = ctx.plugin(PluginHubRuntime)
  await fiber.await()
  const hub = ctx.get('qingclawPluginHub') as PluginHubRuntime
  return { ctx, hub }
}

it('orders rows by position, keeps snapshot identity, and publishes only on change', async () => {
  const { hub } = await boot()
  const empty = hub.items.getSnapshot()
  expect(empty).toEqual([])
  expect(hub.items.getSnapshot()).toBe(empty)

  const published: string[][] = []
  const off = hub.items.subscribe(() => { published.push(hub.items.getSnapshot().map(row => row.id)) })

  const removeLate = hub.register(row('late', 20))
  hub.register({ ...row('early', 10), label: () => 'early' })
  expect(hub.items.getSnapshot().map(row => row.id)).toEqual(['early', 'late'])
  expect(published).toEqual([['late'], ['early', 'late']])

  removeLate()
  removeLate()
  expect(hub.items.getSnapshot().map(row => row.id)).toEqual(['early'])
  expect(published).toEqual([['late'], ['early', 'late'], ['early']])
  off()
})

it('rejects a duplicate or empty id', async () => {
  const { hub } = await boot()
  hub.register(row('once'))
  expect(() => hub.register(row('once'))).toThrow(/duplicate row "once"/u)
  expect(() => hub.register({ ...row('blank'), id: '' })).toThrow(/non-empty id/u)
})

it('runs a row for its conversation and reports a failed action without rethrowing', async () => {
  const { hub } = await boot()
  const action = vi.fn()
  hub.register({ ...row('act'), run: action })
  hub.run('act', 'session-1')
  expect(action).toHaveBeenCalledWith({ sessionId: 'session-1' })

  const failure = new Error('boom')
  hub.register({ ...row('broken'), run: () => { throw failure } })
  hub.register({ ...row('rejected'), run: async () => { throw failure } })
  const reported = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    hub.run('broken', 'session-1')
    hub.run('rejected', 'session-1')
    await Promise.resolve()
    expect(reported).toHaveBeenCalledTimes(2)
  } finally {
    reported.mockRestore()
  }

  // A row whose plugin unloaded while its menu was open is a no-op.
  expect(() => { hub.run('gone', 'session-1') }).not.toThrow()
})
