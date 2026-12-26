import { EventEmitter } from 'node:events'
import {
  BrowserWindow, type BrowserWindowConstructorOptions, type PermissionCheckHandlerHandlerDetails, type WebContents,
  type WindowOpenHandlerResponse,
} from 'electron'
import { beforeEach, expect, it, vi } from 'vitest'
import { MobilePairingWindow } from '../src/mobile-pairing-window.ts'
import type { RemoteMobileBridgeSnapshot } from '../src/mobile/remote-mobile-bridge.ts'

const windows: TestWindow[] = []
const bootstrap = 'http://127.0.0.1:34001/desktop?k=fixture'
type CheckPermission = (
  contents: Pick<WebContents, 'getURL'>, permission: string, origin: string,
  details: Pick<PermissionCheckHandlerHandlerDetails, 'embeddingOrigin'>,
) => boolean
class TestWindow extends EventEmitter {
  readonly show = vi.fn()
  readonly focus = vi.fn()
  readonly getContentSize = vi.fn(() => [420, 252])
  readonly setContentSize = vi.fn()
  readonly loadURL = vi.fn().mockResolvedValue(undefined)
  readonly webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn<(handler: () => WindowOpenHandlerResponse) => void>(),
    getURL: vi.fn(() => 'http://127.0.0.1:34001/desktop'),
    session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn<(handler: CheckPermission) => void>() },
  })
  destroyed = false
  constructor(readonly options?: BrowserWindowConstructorOptions) {
    super()
    if (options) windows.push(this)
  }
  isDestroyed() { return this.destroyed }
  destroy() { this.destroyed = true; this.emit('closed') }
}
vi.mock('electron', () => ({ get BrowserWindow() { return TestWindow }, nativeTheme: { shouldUseDarkColors: false } }))

function kit() {
  const snapshot = { running: true, paired: false } as RemoteMobileBridgeSnapshot
  const bridge = { start: vi.fn().mockResolvedValue(snapshot), stop: vi.fn().mockResolvedValue(undefined),
    snapshot: vi.fn(() => snapshot), createDesktopUrl: vi.fn(() => bootstrap) }
  const parent = new BrowserWindow()
  return { parent, bridge, pairing: new MobilePairingWindow(bridge) }
}
beforeEach(() => { windows.length = 0 })

it('opens one isolated local management page only after the desktop requests it', async () => {
  const { bridge, pairing, parent } = kit()
  expect(bridge.start).not.toHaveBeenCalled()
  await Promise.all([pairing.open(parent, '连接手机'), pairing.open(parent, '连接手机')])
  expect(bridge.start).toHaveBeenCalledTimes(1)
  expect(windows).toHaveLength(1)
  const win = windows[0]!
  expect(win.options?.webPreferences?.partition).toMatch(/^qingclaw-pairing-/)
  expect(win.options?.webPreferences).toMatchObject({
    sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false })
  expect(win.options?.webPreferences).not.toHaveProperty('preload')
  expect(win.loadURL).toHaveBeenCalledWith(bootstrap)
  expect(win.webContents.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: 'deny' })
  for (const url of ['https://example.com/desktop', 'http://127.0.0.1:34001/pair', 'invalid']) {
    const evt = { preventDefault: vi.fn() }
    win.webContents.emit('will-navigate', evt, url)
    expect(evt.preventDefault).toHaveBeenCalledTimes(1)
  }
  const check = win.webContents.session.setPermissionCheckHandler.mock.calls[0]![0]
  const origin = 'http://127.0.0.1:34001'
  expect(check(win.webContents, 'clipboard-sanitized-write', origin, {})).toBe(true)
  expect(check(win.webContents, 'clipboard-read', origin, {})).toBe(false)
  expect(check(win.webContents, 'clipboard-sanitized-write', 'https://example.com', {})).toBe(false)
  expect(check(win.webContents, 'clipboard-sanitized-write', origin, { embeddingOrigin: 'https://example.com' })).toBe(false)
  const local = { preventDefault: vi.fn() }
  win.webContents.emit('will-navigate', local, 'http://127.0.0.1:34001/desktop')
  expect(local.preventDefault).not.toHaveBeenCalled()
  await pairing.open(parent, '连接手机')
  expect(windows).toHaveLength(1)
  expect(win.focus).toHaveBeenCalledTimes(2)
  await pairing.dispose()
})

it('fits short connection states and the QR page without changing the window width', async () => {
  const { pairing, parent } = kit()
  await pairing.open(parent, '连接手机')
  const win = windows[0]!
  expect(win.options?.webPreferences?.enablePreferredSizeMode).toBe(true)
  win.webContents.emit('preferred-size-changed', {}, { width: 100, height: 235 })
  win.webContents.emit('preferred-size-changed', {}, { width: 900, height: 1200 })
  expect(win.setContentSize.mock.calls).toEqual([[420, 235], [420, 600]])
  await pairing.dispose()
})

it('keeps the relay after the management window closes and stops it only when the app exits', async () => {
  const { bridge, pairing, parent } = kit()
  await pairing.open(parent, '连接手机')
  bridge.snapshot.mockReturnValue({ ...bridge.snapshot(), paired: true })
  windows[0]!.destroy()
  expect(bridge.stop).not.toHaveBeenCalled()
  await pairing.dispose({ preserveRoom: true })
  expect(bridge.stop).toHaveBeenCalledWith({ preserveRoom: true })
  await expect(pairing.open(parent, '连接手机')).rejects.toThrow()
})

it('reopens the management page over the same bridge after the window closes', async () => {
  const { bridge, pairing, parent } = kit()
  await pairing.open(parent, '连接手机')
  windows[0]!.destroy()
  await pairing.open(parent, '连接手机')
  expect(windows).toHaveLength(2)
  expect(bridge.start).toHaveBeenCalledTimes(2)
  expect(bridge.stop).not.toHaveBeenCalled()
  await pairing.dispose()
})

it('keeps the bootstrap credential out of errors returned to the caller', async () => {
  const { bridge, pairing, parent } = kit()
  bridge.createDesktopUrl.mockReturnValue('https://example.com/desktop?k=fixture')
  await expect(pairing.open(parent, '连接手机')).rejects.toThrow(/^Could not open the phone pairing window$/)
  expect(windows).toHaveLength(0)
  expect(bridge.stop).toHaveBeenCalledTimes(1)
})
