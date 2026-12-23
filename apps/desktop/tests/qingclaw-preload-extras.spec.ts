// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import type { createQingClawPreloadExtras } from '../src/qingclaw-preload-extras.ts'
import { PREVENT_SLEEP_IPC } from '../src/prevent-sleep-ipc.ts'

const electron = vi.hoisted(() => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), off: vi.fn(), send: vi.fn() },
  webUtils: {},
  sharedTexture: { subtle: { finishTransferSharedTexture: vi.fn() } },
}))
vi.mock('electron', () => electron)
vi.mock('../src/preload-platform.ts', () => ({ markDocumentPlatform: vi.fn(), syncWindowFullscreen: vi.fn() }))
vi.mock('../src/preload-theme.ts', () => ({ syncNativeTheme: vi.fn() }))
vi.mock('../src/preload-windows.ts', () => ({ syncWindowsAppearance: vi.fn() }))
vi.mock('../src/preload-mandatory-overlay.ts', () => ({ installMandatoryUpdateOverlay: vi.fn() }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.resetModules()
})

async function loadDesktop(url = 'dsh-app://app/', isMainFrame = true): Promise<unknown> {
  vi.stubGlobal('process', { ...process, isMainFrame })
  vi.stubGlobal('navigation', new EventTarget())
  vi.stubGlobal('location', new URL(url))
  await import('../src/preload-app.ts')
  return electron.contextBridge.exposeInMainWorld.mock.calls.find(([name]) => name === 'dshDesktop')?.[1]
}

it.each([
  ['dsh-app://app/', false],
  ['dsh-app://shell/index.html', true],
  ['https://example.com/', true],
] as const)('withholds sleep control from %s (main frame %s)', async (url, mainFrame) => {
  expect(await loadDesktop(url, mainFrame)).toEqual({ protocolVersion: 1 })
})

it('forwards the sleep preference and only public state fields to the application', async () => {
  const api = await loadDesktop() as ReturnType<typeof createQingClawPreloadExtras>
  const initial = { revision: 0, enabled: false, error: 'read' }
  const updated = { revision: 1, enabled: true }
  electron.ipcRenderer.invoke.mockResolvedValueOnce(initial).mockResolvedValueOnce({ ...updated, blockerId: 7 })
  await expect(api.preventSleep.get()).resolves.toEqual(initial)
  await expect(api.preventSleep.set(true)).resolves.toEqual(updated)
  expect(electron.ipcRenderer.invoke.mock.calls).toEqual([[PREVENT_SLEEP_IPC.get], [PREVENT_SLEEP_IPC.set, true]])
  const listener = vi.fn()
  const off = api.preventSleep.onChanged(listener)
  const handle = electron.ipcRenderer.on.mock.calls.find(([name]) => name === PREVENT_SLEEP_IPC.changed)![1] as
    (event: unknown, state: unknown) => void
  const failed = { revision: 2, enabled: true, error: 'apply' }
  handle({ sender: {} }, { ...failed, blockerId: 7 })
  expect(listener).toHaveBeenCalledExactlyOnceWith(failed)
  off()
  expect(electron.ipcRenderer.off).toHaveBeenCalledWith(PREVENT_SLEEP_IPC.changed, handle)
})

it('rejects invalid sleep preference calls before sending or registering IPC', async () => {
  const api = await loadDesktop() as {
    preventSleep: { set(value: unknown): Promise<unknown>; onChanged(listener: unknown): void }
  }
  await expect(api.preventSleep.set('false')).rejects.toThrow(TypeError)
  expect(() => { api.preventSleep.onChanged(null) }).toThrow(TypeError)
  expect(electron.ipcRenderer.invoke).not.toHaveBeenCalled()
  expect(electron.ipcRenderer.on.mock.calls.some(([name]) => name === PREVENT_SLEEP_IPC.changed)).toBe(false)
})

it('rejects malformed sleep preference responses and isolates invalid events and listener failures', async () => {
  const api = await loadDesktop() as ReturnType<typeof createQingClawPreloadExtras>
  electron.ipcRenderer.invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ revision: 1, enabled: 0 })
  await expect(api.preventSleep.get()).rejects.toThrow(TypeError)
  await expect(api.preventSleep.set(false)).rejects.toThrow(TypeError)
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  const listener = vi.fn().mockImplementationOnce(() => { throw new Error('listener failed') })
  const off = api.preventSleep.onChanged(listener)
  const handle = electron.ipcRenderer.on.mock.calls.find(([name]) => name === PREVENT_SLEEP_IPC.changed)![1] as
    (event: unknown, state: unknown) => void
  handle({}, { revision: -1, enabled: true })
  handle({}, { revision: 2, enabled: true, error: 'unknown' })
  expect(listener).not.toHaveBeenCalled()
  handle({}, { revision: 3, enabled: true })
  handle({}, { revision: 4, enabled: false })
  expect(report).toHaveBeenCalledTimes(3)
  expect(listener).toHaveBeenLastCalledWith({ revision: 4, enabled: false })
  off()
})
