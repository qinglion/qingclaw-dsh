/** Distribution-only IPC channels for power, page capture, the application badge and macOS Dock menu. */
import type { DesktopDockSession } from '@deepseek-ai/dsh-client-ui-session-status/types'
import { app, ipcMain, Menu, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { DESKTOP_IPC, MAX_DOCK_SESSIONS, SCHEME } from './ipc.ts'
import { installPreventSleep } from './prevent-sleep.ts'
import { capturePageRegion } from './page-capture.ts'
import { DesktopAppBadge } from './app-badge.ts'
import { dockMenuTemplate } from './dock-menu.ts'
import type { DesktopMessages } from './locale.ts'

/** What these channels read from the shell they belong to. */
export interface ExtrasDeps {
  /** Live window whose renderer owns the channels, or undefined before one exists. */
  readonly mainWindow: () => BrowserWindow | undefined
  /** Whether an invocation came from this app's product renderer. */
  readonly assertProductSender: (event: IpcMainInvokeEvent) => BrowserWindow
  readonly messages: () => DesktopMessages
  readonly workspaceAvailable: () => boolean
  readonly inputBlocked: (window: BrowserWindow) => boolean
  readonly focusWindow: () => void
}

function validRow(row: unknown): row is DesktopDockSession {
  if (typeof row !== 'object' || row === null) return false
  const { id, label, current, group } = row as Record<string, unknown>
  return typeof id === 'string' && id.length > 0 && id.length <= 1024
    && typeof label === 'string' && label.length <= 256 && label.trim() !== ''
    && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(label)
    && (current === undefined || current === true)
    && (group === 'recent' || group === 'unread' || group === 'pending')
}

/** Validate the whole renderer replacement before constructing native menu items. */
function validRows(rows: unknown): rows is DesktopDockSession[] {
  if (!Array.isArray(rows) || rows.length > MAX_DOCK_SESSIONS) return false
  const ids = new Set<string>()
  for (const row of rows) {
    if (!validRow(row) || ids.has(row.id)) return false
    ids.add(row.id)
  }
  return true
}

/**
 * Bind the badge and Dock menu to the product document. Account and update screens hide its cached entries.
 * @param deps - shell window, access checks, locale and activation policy.
 * @returns controls to refresh or clear the menu and check whether it supplies the native window title.
 */
export function installQingclawExtras(deps: ExtrasDeps): {
  refresh(): void
  clear(): void
  hasWindowTitle(): boolean
} {
  installPreventSleep(deps)
  const badge = new DesktopAppBadge()
  let count = 0
  let rows: readonly DesktopDockSession[] = []
  let applied: readonly DesktopDockSession[] | undefined
  let messages: DesktopMessages | undefined
  let title: string | undefined

  const owns = (event: IpcMainEvent): boolean => {
    const window = deps.mainWindow()
    return window !== undefined && !window.isDestroyed() && event.sender === window.webContents
      && event.senderFrame !== null && event.senderFrame === window.webContents.mainFrame
      && event.senderFrame.url.startsWith(`${SCHEME}://app/`)
  }

  const refresh = (): void => {
    const available = deps.workspaceAvailable()
    badge.set(available || process.platform !== 'darwin' ? count : 0)
    if (process.platform !== 'darwin' || !app.dock) return
    const next = available && rows.length > 0 ? rows : undefined
    const labels = deps.messages()
    if (next === applied && (next === undefined || labels === messages)) return
    const window = deps.mainWindow()
    const frame = window?.webContents.mainFrame
    const open = (id: DesktopDockSession['id']): void => {
      if (!window || window !== deps.mainWindow() || window.isDestroyed() || !deps.workspaceAvailable()
        || !window.isEnabled() || deps.inputBlocked(window) || window.webContents.mainFrame !== frame
        || applied !== rows || !rows.some(row => row.id === id)) return
      // Select the target before focus can acknowledge the previous conversation.
      window.webContents.send(DESKTOP_IPC.dockOpen, id)
      deps.focusWindow()
    }
    const current = next?.find(row => row.current)?.label
    if (current !== title) {
      title = current
      if (window && !window.isDestroyed()) window.setTitle(current ?? app.name)
    }
    try {
      app.dock.setMenu(Menu.buildFromTemplate(dockMenuTemplate(next ?? [], labels, open)))
      applied = next
      messages = labels
    } catch (error) {
      console.warn('desktop: Dock menu unavailable', error)
    }
  }

  ipcMain.handle(DESKTOP_IPC.capturePageRegion, (event, region: unknown) =>
    capturePageRegion(deps.assertProductSender(event), region))
  ipcMain.on(DESKTOP_IPC.attentionBadge, (event, value: unknown) => {
    if (!owns(event) || typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return
    count = value
    refresh()
  })
  if (process.platform === 'darwin') {
    ipcMain.on(DESKTOP_IPC.dockSessions, (event, value: unknown) => {
      if (!owns(event) || !validRows(value)) return
      rows = value
      refresh()
    })
  }
  return {
    refresh,
    clear() {
      rows = []
      count = 0
      refresh()
    },
    hasWindowTitle: () => title !== undefined,
  }
}
