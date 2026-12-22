/** Identify the selected startup window to the Windows update progress process. */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'

/**
 * Mark the loaded workspace or welcome window after show. Auxiliary windows never receive this property.
 * @param window - The primary window selected by Desktop startup.
 * @param runtime - The bundled runtime directory containing the packaged Koffi module.
 * @returns True when Windows accepted the property. A later presentation can retry a failed write.
 */
export function markRestartWindow(window: BrowserWindow, runtime: string): boolean {
  if (window.isDestroyed()) return false
  try {
    const koffi = createRequire(join(runtime, 'package.json'))('koffi') as typeof import('koffi').default
    const user = koffi.load('user32.dll')
    const setProperty = user.func('__stdcall', 'SetPropW', 'int', ['uintptr_t', 'str16', 'uintptr_t'])
    const handle = window.getNativeWindowHandle().readBigUInt64LE()
    if (setProperty(handle, 'HarnessInstaller.PrimaryWindow', 1)) return true
    console.warn('Desktop update: Windows could not mark the startup window')
  } catch (error) {
    // The progress process is optional. Never interrupt startup to dismiss it.
    console.warn('Desktop update: could not mark the startup window', error)
  }
  return false
}
