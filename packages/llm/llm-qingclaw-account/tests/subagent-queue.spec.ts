/** Deterministic account-level admission with synthetic login identities. */
import { expect, it } from 'vitest'
import { AccountRequestQueue } from '../src/account-request-queue.ts'

it('runs three of eight sibling requests and hands each permit to the next live waiter in FIFO order', async () => {
  const queue = new AccountRequestQueue(3)
  const started: number[] = []
  const calls = Array.from({ length: 8 }, (_, index) => {
    const controller = new AbortController()
    const entered = Promise.withResolvers<undefined>()
    const done = Promise.withResolvers<undefined>()
    const run = async () => {
      using permit = await queue.acquire('one', controller.signal)
      started.push(index)
      entered.resolve(undefined)
      await done.promise
      return permit.waited
    }
    return { controller, entered: entered.promise, done, result: run() }
  })
  await Promise.all(calls.slice(0, 3).map(call => call.entered))
  expect(started).toEqual([0, 1, 2])
  calls[4]!.controller.abort()
  await expect(calls[4]!.result).rejects.toMatchObject({ failure: { code: 'ABORTED' } })
  for (const [releasing, entering] of [[1, 3], [2, 5], [3, 6], [0, 7]] as const) {
    calls[releasing]!.done.resolve(undefined)
    await calls[entering]!.entered
    expect(started.at(-1)).toBe(entering)
  }
  for (const call of calls) call.done.resolve(undefined)
  expect(await Promise.all(calls.filter((_, i) => i !== 4).map(call => call.result))).toEqual([
    false, false, false, true, true, true, true,
  ])
  expect(started).toEqual([0, 1, 2, 3, 5, 6, 7])
})

it('keeps logins independent and cancels pending requests on sign-out', async () => {
  const queue = new AccountRequestQueue(3)
  const controller = new AbortController()
  controller.abort()
  await expect(queue.acquire('one', controller.signal)).rejects.toMatchObject({ failure: { code: 'ABORTED' } })
  using first = await queue.acquire('one')
  using second = await queue.acquire('one')
  using third = await queue.acquire('one')
  const queued = queue.acquire('one')
  using independent = await queue.acquire('two')
  expect([first, second, third, independent].every(permit => !permit.waited)).toBe(true)
  queue.cancelPending()
  await expect(queued).rejects.toMatchObject({ failure: { code: 'ABORTED' } })
})

it.each([1, 3, 5])('keeps 128 tasks moving at concurrency %i even after a failure', async (limit) => {
  const queue = new AccountRequestQueue(limit)
  const started: number[] = []
  let active = 0
  let peak = 0
  const tasks = Array.from({ length: 128 }, async (_, id) => {
    using permit = await queue.acquire('login')
    started.push(id)
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
    if (id === 1) throw new Error('simulated model refusal')
    return permit.waited
  })
  const results = await Promise.allSettled(tasks)
  expect(peak).toBe(limit)
  expect(started).toEqual(Array.from({ length: 128 }, (_, index) => index))
  expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
  using next = await queue.acquire('login')
  expect(next.waited).toBe(false)
})
