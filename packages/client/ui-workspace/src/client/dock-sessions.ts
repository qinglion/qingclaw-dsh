/** macOS Dock navigation uses the sidebar's Session titles, Session recency and reading state. */
import type { Context } from '@deepseek-ai/cordis'
import type { DesktopAttentionBridge, DesktopDockSession } from '@deepseek-ai/dsh-client-ui-session-status/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { orderByRecency, sessionTitle } from './tree.ts'

const RECENT_LIMIT = 10

/** Native menu rows are single-line and the Desktop bridge accepts up to 256 UTF-16 code units. */
function menuLabel(title: string): string {
  const line = title.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim()
  if (line.length <= 256) return line
  return line.slice(0, 255).replace(/[\uD800-\uDBFF]$/u, '') + '…'
}

function dockRows(ctx: Context): DesktopDockSession[] {
  const list = ctx.sessions.list.getSnapshot()
  const workspaces = ctx.workspaces.list.getSnapshot()
  if (workspaces.phase !== 'ready' || list.phase !== 'ready') return []
  const statuses = ctx.uiSession.sessionStatus.getSnapshot()
  const archived = new Set(workspaces.archivedSessionIds)
  const conversation = ctx.layout.panelInfo.getSnapshot().activePanelId === null
  const t = ctx.locale.bind('workspace')
  const rows: DesktopDockSession[] = []
  let recent = 0
  for (const id of orderByRecency(list.ids, list.byId)) {
    const session = list.byId[id]
    if (session === undefined) continue
    if (session.origin === 'subagent' || archived.has(id)) continue
    const current = conversation && (session.retainedBy.mainView ?? 0) > 0
    const status = statuses.get(id)
    let group: DesktopDockSession['group']
    if (status?.pendingInteraction !== undefined) group = 'pending'
    else if (status?.completionUnread) group = 'unread'
    else {
      if (session.blank || session.origin === 'side' || (recent >= RECENT_LIMIT && !current)) continue
      group = 'recent'
      recent++
    }
    const label = session.blank ? t('session.new') : (menuLabel(sessionTitle(session)) || t('session.untitled'))
    const row = { id, group, label }
    if (current) rows.unshift({ ...row, current: true })
    else rows.push(row)
  }
  return rows
}

/**
 * Bind the native Dock menu for the lifetime of the Workspace plugin.
 * @param ctx - Workspace plugin context with navigation sources and localized labels.
 * @param openSession - the sidebar's navigation action.
 * @param markSession - the sidebar's explicit reading action for a reselected Session.
 */
export function installDockSessions(
  ctx: Context,
  openSession: (id: SessionId) => void,
  markSession: (id: SessionId, unread: boolean) => void,
): void {
  if (typeof window === 'undefined') return
  const dock = (window as Window & { dshDesktop?: { attention?: DesktopAttentionBridge } }).dshDesktop?.attention?.dock
  if (!dock) return
  ctx.effect(() => {
    let shown: readonly DesktopDockSession[] = []
    const publish = (): void => {
      const rows = dockRows(ctx)
      if (shown.length === rows.length && rows.every(({ id, group, current, label }, index) => {
        const previous = shown[index]
        return id === previous?.id && group === previous.group && current === previous.current && label === previous.label
      })) return
      shown = rows
      dock.update(rows)
    }
    const status = ctx.uiSession.sessionStatus
    const dispose = [
      ctx.sessions.list.subscribe(publish), ctx.workspaces.list.subscribe(publish),
      status.subscribe(publish), ctx.layout.panelInfo.subscribe(publish), ctx.locale.subscribe(publish),
      dock.subscribe((id) => {
        if (!shown.some(row => row.id === id) || !dockRows(ctx).some(row => row.id === id)) return
        const reselected = (ctx.sessions.list.getSnapshot().byId[id]?.retainedBy.mainView ?? 0) > 0
        openSession(id)
        // A new selection acknowledges its loaded contents. Focus alone preserves a manual unread mark.
        if (reselected && status.getSnapshot().get(id)?.completionUnread && status.readingReady.getSnapshot()
          && ctx.remoteAccess.source('session', id, 'sessionStatus/mark').getSnapshot()) markSession(id, false)
      }),
    ]
    publish()
    return () => {
      for (const stop of dispose) stop()
      if (shown.length > 0) dock.update([])
    }
  }, 'ui-workspace: Dock Sessions')
}
