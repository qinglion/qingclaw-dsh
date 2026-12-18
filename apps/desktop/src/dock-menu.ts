/** Session groups added to the system-owned macOS Dock menu. */
import type { DesktopDockSession } from '@deepseek-ai/dsh-client-ui-session-status/types'
import type { MenuItemConstructorOptions } from 'electron'
import type { DesktopMessages } from './locale.ts'

const VISIBLE_PER_GROUP = 3

/**
 * Build Dock shortcuts in the same order as the supplied Sessions within each group.
 * @param rows - Session labels and groups from the product window.
 * @param messages - Active Desktop dictionary.
 * @param open - Open the selected Session in the product window.
 * @returns Custom entries only, leaving window and application actions to macOS.
 */
export function dockMenuTemplate(
  rows: readonly DesktopDockSession[],
  messages: DesktopMessages,
  open: (id: DesktopDockSession['id']) => void,
): MenuItemConstructorOptions[] {
  const headings = {
    unread: messages.dockUnread,
    pending: messages.dockPending,
    recent: messages.dockRecent,
  } satisfies Record<DesktopDockSession['group'], string>
  const menu: MenuItemConstructorOptions[] = []
  for (const [group, heading] of Object.entries(headings)) {
    const items = rows.filter(row => row.group === group).map(({ id, label }) => ({
      label, click: () => { open(id) },
    }))
    if (items.length === 0) continue
    if (menu.length > 0) menu.push({ type: 'separator' })
    menu.push({ label: heading, enabled: false })
    menu.push(...items.slice(0, VISIBLE_PER_GROUP))
    if (items.length > VISIBLE_PER_GROUP) menu.push({ label: messages.dockMore, submenu: items.slice(VISIBLE_PER_GROUP) })
  }
  return menu
}
