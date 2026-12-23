/** QingClaw extensions to the trusted application preload. */
import { ipcRenderer } from 'electron'
import { PREVENT_SLEEP_IPC, type DesktopPreventSleepBridge, type DesktopPreventSleepState } from './prevent-sleep-ipc.ts'

function rejectPreventSleepInput(field: string): never {
  throw /* plain-error: The isolated bridge received a malformed IPC value. */ new TypeError(`Invalid preventSleep ${field}`)
}

function parsePreventSleepState(value: unknown): DesktopPreventSleepState {
  if (typeof value !== 'object' || value === null) rejectPreventSleepInput('state')
  const { revision, enabled, error } = value as Record<string, unknown>
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) rejectPreventSleepInput('revision')
  if (typeof enabled !== 'boolean') rejectPreventSleepInput('enabled')
  if (error === undefined) return { revision, enabled }
  if (error !== 'read' && error !== 'apply') rejectPreventSleepInput('error')
  return { revision, enabled, error }
}

/** @returns Product-only desktop preferences with the Electron event and native request ID kept private. */
export function createQingClawPreloadExtras(): { readonly preventSleep: DesktopPreventSleepBridge } {
  return {
    preventSleep: {
      get: async () => parsePreventSleepState(await ipcRenderer.invoke(PREVENT_SLEEP_IPC.get)),
      async set(enabled) {
        if (typeof enabled !== 'boolean') rejectPreventSleepInput('enabled')
        return parsePreventSleepState(await ipcRenderer.invoke(PREVENT_SLEEP_IPC.set, enabled))
      },
      onChanged(listener) {
        if (typeof listener !== 'function') rejectPreventSleepInput('listener')
        const handle = (_event: Electron.IpcRendererEvent, value: unknown): void => {
          try { listener(parsePreventSleepState(value)) }
          catch (error) { console.error('Desktop sleep prevention update failed', error) }
        }
        ipcRenderer.on(PREVENT_SLEEP_IPC.changed, handle)
        return () => { ipcRenderer.off(PREVENT_SLEEP_IPC.changed, handle) }
      },
    },
  }
}
