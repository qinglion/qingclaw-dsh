import { expect, it, vi } from 'vitest'
import { DesktopPreventSleepSource, type DesktopPreventSleepState } from '../src/client/desktop-prevent-sleep-source.ts'

function fixture() {
  const get = Promise.withResolvers<DesktopPreventSleepState>()
  const set = Promise.withResolvers<DesktopPreventSleepState>()
  const save = vi.fn(() => set.promise)
  let emit!: (state: DesktopPreventSleepState) => void
  const source = new DesktopPreventSleepSource({
    get: () => get.promise, set: save, onChanged(listener) { emit = listener; return () => {} },
  })
  return { source, get, set, save, emit }
}

it('preserves newer shell changes across delayed reads, writes and notifications', async () => {
  const f = fixture()
  f.emit({ revision: 2, enabled: true })
  f.get.resolve({ revision: 1, enabled: false })
  await f.get.promise
  expect(f.source.store.getSnapshot().state?.enabled).toBe(true)
  const pending = f.source.request(false)
  await f.source.request(false)
  expect(f.save).toHaveBeenCalledOnce()
  f.emit({ revision: 4, enabled: true })
  f.emit({ revision: 3, enabled: false })
  f.set.resolve({ revision: 3, enabled: false })
  await pending
  expect(f.source.store.getSnapshot()).toEqual({ pending: false, state: { revision: 4, enabled: true } })
  f.source.dispose()
})

it('ignores late changes after unloading the settings plugin', async () => {
  const f = fixture()
  const before = f.source.store.getSnapshot()
  f.source.dispose()
  f.emit({ revision: 1, enabled: true })
  f.get.resolve({ revision: 2, enabled: false })
  await f.get.promise
  await f.source.request(false)
  expect(f.save).not.toHaveBeenCalled()
  expect(f.source.store.getSnapshot()).toBe(before)
})

it('keeps the new shell preference when a superseded write rejects', async () => {
  const f = fixture()
  f.get.resolve({ revision: 1, enabled: true })
  await f.get.promise
  const pending = f.source.request(false)
  const state = { revision: 2, enabled: false }
  f.emit(state)
  f.set.reject(new Error('IPC disconnected'))
  await pending
  expect(f.source.store.getSnapshot()).toEqual({ pending: false, state })
  f.source.dispose()
})
