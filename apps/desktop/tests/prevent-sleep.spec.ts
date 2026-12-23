/** QingClaw power requests owned by the primary process, without changing the machine's power policy. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { BrowserWindow, PowerSaveBlocker } from 'electron'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { installPreventSleep } from '../src/prevent-sleep.ts'
import { PREVENT_SLEEP_IPC, type DesktopPreventSleepState } from '../src/prevent-sleep-ipc.ts'

type Handler = (event: unknown, input?: unknown) => Promise<DesktopPreventSleepState>
const native = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const handlers = new Map<string, Handler>()
  return {
    app: Object.assign(new EventEmitter(), { getPath: vi.fn<() => string>() }),
    ipcMain: { handle: (channel: string, fn: Handler) => handlers.set(channel, fn) },
    handlers,
    powerMonitor: Object.assign(new EventEmitter(), { isOnBatteryPower: vi.fn(() => false) }),
    powerSaveBlocker: {
      start: vi.fn<PowerSaveBlocker['start']>(),
      stop: vi.fn<PowerSaveBlocker['stop']>(),
      isStarted: vi.fn<PowerSaveBlocker['isStarted']>(),
    },
  }
})
vi.mock('electron', () => native)
vi.mock('@deepseek-ai/dsh-atomic-write', async (importOriginal) => {
  const atomic = await importOriginal<typeof import('@deepseek-ai/dsh-atomic-write')>()
  return { writeFileAtomic: vi.fn(atomic.writeFileAtomic) }
})

afterEach(() => {
  native.app.emit('will-quit')
  native.app.removeAllListeners()
  native.powerMonitor.removeAllListeners()
  native.handlers.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

function fixture(raw?: string | null) {
  const root = mkdtempSync(join(tmpdir(), 'qingclaw-prevent-sleep-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const file = join(root, 'desktop', 'qingclaw-prevent-sleep.json')
  if (raw !== undefined) {
    mkdirSync(join(root, 'desktop'))
    if (raw === null) mkdirSync(file)
    else writeFileSync(file, raw)
  }
  native.app.getPath.mockReturnValue(root)
  const held = new Set<number>()
  let next = 0
  const blocker = native.powerSaveBlocker
  blocker.start.mockImplementation(() => { held.add(next); return next++ })
  blocker.isStarted.mockImplementation(id => held.has(id))
  blocker.stop.mockImplementation(id => held.delete(id))
  const contents = { isDestroyed: vi.fn(() => false), getURL: vi.fn(() => 'dsh-app://app/'), send: vi.fn() }
  const window = Object.assign({} as BrowserWindow, { webContents: contents, isDestroyed: () => false })
  const mainWindow = vi.fn<() => BrowserWindow | undefined>(() => window)
  installPreventSleep({
    mainWindow,
    assertProductSender: (event: unknown) => {
      if (event !== 'product') throw new Error('unowned')
      return window
    },
  })
  const get = () => native.handlers.get(PREVENT_SLEEP_IPC.get)!('product')
  const set = (enabled: unknown) => native.handlers.get(PREVENT_SLEEP_IPC.set)!('product', enabled)
  return { file, held, blocker, contents, mainWindow, get, set }
}

it('stays off by default and keeps the single request separate from update preferences', async () => {
  const { file, held, blocker, get, set } = fixture()
  expect(await get()).toEqual({ revision: 0, enabled: false })
  expect(existsSync(file)).toBe(false)
  expect(() => native.handlers.get(PREVENT_SLEEP_IPC.get)!('guest')).toThrow('unowned')
  expect(() => native.handlers.get(PREVENT_SLEEP_IPC.set)!('guest', true)).toThrow('unowned')
  expect(() => set('true')).toThrow(TypeError)
  await Promise.all([set(true), set(true)])
  expect([...held]).toEqual([0])
  expect(blocker.start).toHaveBeenCalledOnce()
  expect(existsSync(join(file, '..', 'settings.json'))).toBe(false)
  await Promise.all([set(false), set(true), set(false)])
  expect(held.size).toBe(0)
  expect(readFileSync(file, 'utf8').trim()).toBe('false')
  native.powerMonitor.emit('resume')
  expect(held.size).toBe(0)
})

it('restores before any settings request, survives window loss and releases only on final quit', async () => {
  const { held, blocker, mainWindow, contents } = fixture('true')
  mainWindow.mockReturnValue(undefined)
  await vi.waitFor(() => { expect(held.size).toBe(1) })
  expect(contents.send).not.toHaveBeenCalled()
  native.powerMonitor.emit('resume')
  expect(blocker.stop).toHaveBeenCalledWith(0)
  expect([...held]).toEqual([1])
  native.app.emit('will-quit')
  expect(held.size).toBe(0)
  expect(native.powerMonitor.listenerCount('resume')).toBe(0)
})

it('requests an active display on Windows battery power and restores idle sleep protection on AC', async () => {
  vi.stubGlobal('process', { ...process, platform: 'win32' })
  const { blocker, held, contents, set } = fixture()
  const state = await set(true)
  expect(contents.send).toHaveBeenCalledExactlyOnceWith(PREVENT_SLEEP_IPC.changed, state)
  expect(blocker.start).toHaveBeenLastCalledWith('prevent-app-suspension')
  native.powerMonitor.isOnBatteryPower.mockReturnValueOnce(true)
  native.powerMonitor.emit('on-battery')
  expect(blocker.start).toHaveBeenLastCalledWith('prevent-display-sleep')
  native.powerMonitor.emit('on-ac')
  expect(blocker.start).toHaveBeenLastCalledWith('prevent-app-suspension')
  expect(held.size).toBe(1)
  expect(contents.send).toHaveBeenCalledOnce()
})

it('does not treat a malformed preference as consent and retries after repair', async () => {
  const { file, held, get } = fixture('"true"')
  expect(await get()).toMatchObject({ enabled: false, error: 'read' })
  expect(held.size).toBe(0)
  writeFileSync(file, 'true')
  expect(await get()).toEqual({ revision: 1, enabled: true })
  expect(held.size).toBe(1)
})

it('keeps the old request on failed saves and accepts another attempt', async () => {
  const { held, get, set } = fixture('true')
  vi.mocked(writeFileAtomic).mockRejectedValueOnce(new Error('disk full'))
  await expect(set(false)).rejects.toThrow('disk full')
  expect((await get()).enabled).toBe(true)
  expect(held.size).toBe(1)
  await set(false)
  expect(held.size).toBe(0)
})

it('falls back to keeping the display awake if the ordinary request cannot start', async () => {
  const { held, blocker, set } = fixture()
  blocker.start.mockReturnValueOnce(42)
  expect(await set(true)).toEqual({ revision: 1, enabled: true })
  expect(blocker.start.mock.calls).toEqual([['prevent-app-suspension'], ['prevent-display-sleep']])
  expect(held.size).toBe(1)
})

it('notifies the renderer when a failed renewal recovers and cancels retries on quit', async () => {
  const { held, blocker, contents, get } = fixture('true')
  await get()
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  blocker.start.mockImplementationOnce(() => { throw new Error('failed') }).mockReturnValueOnce(43)
  native.powerMonitor.emit('resume')
  expect(contents.send).toHaveBeenLastCalledWith(PREVENT_SLEEP_IPC.changed, { revision: 2, enabled: true, error: 'apply' })
  expect(held.size).toBe(0)
  vi.advanceTimersByTime(30_000)
  expect(held.size).toBe(1)
  expect(contents.send).toHaveBeenLastCalledWith(PREVENT_SLEEP_IPC.changed, { revision: 3, enabled: true })
  blocker.start.mockReturnValueOnce(44).mockReturnValueOnce(45)
  native.powerMonitor.emit('resume')
  native.app.emit('will-quit')
  vi.advanceTimersByTime(60_000)
  expect(held.size).toBe(0)
})

it('retries a refused release without losing the outstanding request ID', async () => {
  const { held, blocker, set } = fixture('true')
  blocker.stop.mockReturnValueOnce(false)
  expect(await set(false)).toMatchObject({ enabled: false, error: 'apply' })
  expect([...held]).toEqual([0])
  expect(await set(false)).toEqual({ enabled: false, revision: 3 })
  expect(held.size).toBe(0)
})

it('never acquires after quitting during a preference write', async () => {
  const { held, set } = fixture()
  const writing = Promise.withResolvers<undefined>()
  const saved = Promise.withResolvers<undefined>()
  vi.mocked(writeFileAtomic).mockImplementationOnce(async () => { writing.resolve(undefined); await saved.promise })
  const pending = set(true)
  await writing.promise
  native.app.emit('will-quit')
  saved.resolve(undefined)
  await pending
  expect(held.size).toBe(0)
})

it('keeps an unreadable device file off without replacing it', async () => {
  const { get, held } = fixture(null)
  expect(await get()).toMatchObject({ enabled: false, error: 'read' })
  expect(held.size).toBe(0)
  expect(writeFileAtomic).not.toHaveBeenCalled()
})

it('ignores a late startup read and already queued requests after exit', async () => {
  const { held, get, set } = fixture('true')
  const pending = set(true)
  native.app.emit('will-quit')
  expect(await pending).toEqual({ revision: 0, enabled: false })
  expect((await get()).enabled).toBe(false)
  expect(held.size).toBe(0)
})

it('skips other documents and preserves the request if a window closes during notification', async () => {
  const { contents, set, held } = fixture()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  contents.getURL.mockReturnValueOnce('dsh-app://shell/')
  await set(true)
  expect(contents.send).not.toHaveBeenCalled()
  contents.send.mockImplementationOnce(() => { throw new Error('window closed') })
  await set(false)
  expect(warn).toHaveBeenCalledOnce()
  expect(held.size).toBe(0)
})

it('does not stack a fallback on a request whose release cannot be confirmed', async () => {
  const { held, blocker, set } = fixture()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  blocker.isStarted.mockImplementationOnce(() => { throw new Error('check failed') })
  blocker.stop.mockReturnValueOnce(false)
  expect(await set(true)).toMatchObject({ enabled: true, error: 'apply' })
  expect(blocker.start).toHaveBeenCalledOnce()
  expect([...held]).toEqual([0])
  expect(await set(true)).toEqual({ revision: 2, enabled: true })
  expect([...held]).toEqual([1])
})

it('contains power API failures when renewing and quitting', async () => {
  const { blocker, get } = fixture('true')
  await get()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  blocker.stop.mockImplementation(() => { throw new Error('power service failed') })
  native.powerMonitor.emit('resume')
  expect((await get()).error).toBe('apply')
  native.app.emit('will-quit')
  expect(warn).toHaveBeenCalledTimes(2)
})
