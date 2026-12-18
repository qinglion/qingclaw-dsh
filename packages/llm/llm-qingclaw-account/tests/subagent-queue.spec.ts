/** Deterministic account-level admission with synthetic login identities. */
import { expect, it } from 'vitest'
import { SubagentQueue } from '../src/subagent-queue.ts'

it('runs three of eight sibling requests and hands each permit to the next live waiter in FIFO order', async () => {
  const queue = new SubagentQueue()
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
  const queue = new SubagentQueue()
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
