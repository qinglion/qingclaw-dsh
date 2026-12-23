/** Load the shipped main bundle through the single-instance lock, before any Host or window can start. */
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import manifest from '../package.json' with { type: 'json' }

const startup = Promise.withResolvers()
const root = join(tmpdir(), `desktop-startup-${randomUUID()}`)
let locked = false

// Only Electron is replaced. The real updater reads the app version and, on macOS,
// subscribes to the native updater before the Desktop entry requests readiness.
export const autoUpdater = new EventEmitter()
export const protocol = { registerSchemesAsPrivileged() {} }
export const app = Object.assign(new EventEmitter(), {
  isPackaged: true,
  getAppPath: () => fileURLToPath(new URL('../', import.meta.url)),
  getVersion: () => manifest.version,
  getPath: () => root,
  setPath() {},
  setAppLogsPath() {},
  requestSingleInstanceLock() {
    locked = true
    return true
  },
  whenReady() {
    if (locked) startup.resolve()
    // Do not advance into main(), which needs the sealed production manifest.
    return new Promise(() => {})
  },
  exit(code) { startup.reject(new Error(`Desktop exited before readiness (code ${code})`)) },
  quit() { startup.reject(new Error('Desktop quit before readiness')) },
})

// These bindings are linked at import time and must stay unused until Electron is ready.
const unused = undefined
export {
  unused as BrowserWindow, unused as Menu, unused as Notification, unused as Tray,
  unused as WebContentsView, unused as clipboard, unused as dialog, unused as ipcMain,
  unused as nativeImage, unused as nativeTheme, unused as powerMonitor, unused as powerSaveBlocker, unused as safeStorage,
  unused as session, unused as sharedTexture, unused as shell, unused as systemPreferences,
}

async function checkStartup() {
  process.resourcesPath = root
  const electron = import.meta.resolve('electron')
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      // The updater's CommonJS require can reach the hook as a resolved file URL.
      if (specifier === 'electron' || specifier === electron) return { url: import.meta.url, shortCircuit: true }
      return next(specifier, context)
    },
  })
  const timer = setTimeout(() => startup.reject(new Error('Desktop did not request readiness within 15 seconds')), 15_000)
  try {
    await Promise.all([import('../lib/main.js'), startup.promise])
    console.log('Desktop main bundle acquired the application lock and requested readiness')
  } finally {
    clearTimeout(timer)
    hooks.deregister()
  }
}

// The CommonJS updater must be able to require this module synchronously.
checkStartup().catch(error => {
  console.error(error)
  process.exitCode = 1
})
