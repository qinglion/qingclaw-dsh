/** QingClaw keeps one power request for the lifetime of the desktop, independent of windows and tasks. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { app, ipcMain, powerMonitor, powerSaveBlocker } from 'electron'
import type { ExtrasDeps } from './ipc-extras.ts'
import { SCHEME } from './ipc.ts'
import { PREVENT_SLEEP_IPC, type DesktopPreventSleepState } from './prevent-sleep-ipc.ts'

type PowerDeps = Pick<ExtrasDeps, 'mainWindow' | 'assertProductSender'>

// On Windows battery power Modern Standby can expire execution requests after the idle timeout.
const systemFirst = ['prevent-app-suspension', 'prevent-display-sleep'] as const
const displayFirst = ['prevent-display-sleep', 'prevent-app-suspension'] as const

/** The single-instance main process is the only writer of this device preference. */
class DesktopPreventSleep {
  private readonly file = join(app.getPath('userData'), 'desktop', 'qingclaw-prevent-sleep.json')
  private state: DesktopPreventSleepState = { revision: 0, enabled: false }
  private id: number | undefined
  private disposed = false
  private retry: NodeJS.Timeout | undefined
  private pending: Promise<void>

  /** @param deps - Supplies the current product window even after a window replacement. */
  constructor(private readonly deps: PowerDeps) {
    this.pending = this.load()
  }

  private async load(): Promise<void> {
    let raw: string | undefined
    try { raw = (await readFile(this.file, 'utf8')).trim() } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') raw = 'false'
    }
    if (this.disposed) return
    if (raw !== 'true' && raw !== 'false') {
      this.state = { revision: this.state.revision, enabled: false, error: 'read' }
      return
    }
    this.apply(raw === 'true')
  }

  /** @returns The saved choice, retrying a failed read when Settings requests it. */
  get(): Promise<DesktopPreventSleepState> {
    return this.enqueue(async () => {
      if (this.state.error === 'read') await this.load()
    })
  }

  /**
   * @param enabled - New choice or a retry of the saved system request.
   * @returns Applied state. A failed save leaves the current request untouched.
   */
  set(enabled: boolean): Promise<DesktopPreventSleepState> {
    return this.enqueue(async () => {
      if (this.state.enabled !== enabled || this.state.error === 'read') {
        await writeFileAtomic(this.file, String(enabled) + '\n', { mode: 0o600, dirMode: 0o700 })
      }
      this.apply(enabled, this.state.error === 'apply')
    })
  }

  private enqueue(action: () => Promise<void>): Promise<DesktopPreventSleepState> {
    const change = this.pending.then(async () => {
      if (!this.disposed) await action()
      return this.state
    })
    this.pending = change.then(() => {}, () => {})
    return change
  }

  /** Resume can invalidate the OS request even when Electron still has its ID. */
  renew(): void {
    if (this.state.enabled || this.state.error === 'apply') this.apply(this.state.enabled, true)
  }

  private apply(enabled: boolean, renew = false): void {
    if (this.disposed) return
    clearTimeout(this.retry)
    let ok = false
    try {
      const ready = (enabled && !renew) || this.release()
      ok = ready && (!enabled || this.acquire())
    } catch (error) {
      console.warn('Desktop power request failed', error)
    }
    if (!ok) {
      this.retry = setTimeout(() => { this.renew() }, 30_000)
      this.retry.unref()
    }
    const error = ok ? undefined : 'apply'
    if (this.state.enabled === enabled && this.state.error === error) return
    this.state = { revision: this.state.revision + 1, enabled, ...(error ? { error } : {}) }
    const window = this.deps.mainWindow()
    if (!window || window.isDestroyed()) return
    const contents = window.webContents
    if (contents.isDestroyed() || !contents.getURL().startsWith(`${SCHEME}://app/`)) return
    try { contents.send(PREVENT_SLEEP_IPC.changed, this.state) } catch (error) {
      console.warn('Desktop sleep preference notification failed', error)
    }
  }

  private acquire(): boolean {
    if (this.id !== undefined && powerSaveBlocker.isStarted(this.id)) return true
    const modes = process.platform === 'win32' && powerMonitor.isOnBatteryPower() ? displayFirst : systemFirst
    for (const mode of modes) {
      try {
        this.id = powerSaveBlocker.start(mode)
        if (powerSaveBlocker.isStarted(this.id)) return true
      } catch (error) {
        console.warn('Desktop could not request', mode, error)
      }
      if (!this.release()) return false
    }
    return false
  }

  private release(): boolean {
    if (this.id === undefined) return true
    if (!powerSaveBlocker.stop(this.id) && powerSaveBlocker.isStarted(this.id)) return false
    this.id = undefined
    return true
  }

  /** Prevent a pending save or retry from acquiring a blocker during shutdown. */
  dispose(): void {
    this.disposed = true
    clearTimeout(this.retry)
    try { this.release() } catch (error) {
      console.warn('Desktop could not release its power request before exit', error)
    }
  }
}

/**
 * Bind sleep control to the same trusted top frame as QingClaw's other native actions.
 * @param deps - Product window and sender checks from the desktop shell.
 */
export function installPreventSleep(deps: PowerDeps): void {
  const sleep = new DesktopPreventSleep(deps)
  ipcMain.handle(PREVENT_SLEEP_IPC.get, (event) => {
    deps.assertProductSender(event)
    return sleep.get()
  })
  ipcMain.handle(PREVENT_SLEEP_IPC.set, (event, enabled: unknown) => {
    deps.assertProductSender(event)
    if (typeof enabled !== 'boolean') throw /* plain-error: Reject malformed private IPC arguments. */ new TypeError('Invalid sleep preference')
    return sleep.set(enabled)
  })
  const renew = (): void => { sleep.renew() }
  powerMonitor.on('resume', renew)
  if (process.platform === 'win32') {
    powerMonitor.on('on-ac', renew)
    powerMonitor.on('on-battery', renew)
  }
  app.on('will-quit', () => {
    powerMonitor.off('resume', renew)
    powerMonitor.off('on-ac', renew)
    powerMonitor.off('on-battery', renew)
    sleep.dispose()
  })
}
