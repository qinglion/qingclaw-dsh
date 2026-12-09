// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import type { ISessions, SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { IWorkspaces, WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, expect, it, vi } from 'vitest'
import { installDesktopBadge, sessionAttentionCount } from '../src/client/desktop-badge.ts'
import { UiSessionStatus } from '../src/client/status.ts'
import type { SessionReadState } from '../src/types.ts'

const sessionId = (value: string): SessionId => value as SessionId
const interaction = (id: SessionId, kind: 'approval' | 'plan-review' | 'question'): SessionPendingInteraction =>
  ({ key: `${kind}:${id}`, kind, sessionId: id }) as SessionPendingInteraction
const roots: Context[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  Reflect.deleteProperty(window, 'dshDesktop')
})

function bench(phase: WorkspaceSnapshot['phase'] = 'ready') {
  const update = vi.fn()
  Object.assign(window, { dshDesktop: { attention: { update } } })
  const ctx = new Context()
  roots.push(ctx)
  ctx.provide('remote', { $on: () => () => {}, sessionStatus: { mark: vi.fn() } } as never)
  const list = createSnapshotStore<SessionListState>({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })
  const workspaces = createSnapshotStore<WorkspaceSnapshot>({
    items: [], archivedSessionIds: [], pinnedSessionIds: [], phase, state: 'idle', error: null,
  })
  const workspaceController: Pick<IWorkspaces, 'list'> = { list: workspaces }
  ctx.provide('workspaces', workspaceController as never)
  const pending = createSnapshotStore<ReadonlyMap<SessionId, SessionPendingInteraction>>(new Map())
  const sessions: Pick<ISessions, 'list' | 'binding'> = { list, binding: () => undefined }
  ctx.provide('sessions', sessions as never)
  const status = new UiSessionStatus(ctx, sessions, pending)
  status.reading.replace([])
  const row = (id: SessionId, value: Partial<SessionListState['byId'][SessionId]> = {}): void => {
    list.update((draft) => {
      draft.ids.push(id)
      draft.byId[id] = { id, displayTitle: id, running: false, retainedBy: {}, blank: false, updatedAt: 1, ...value }
    })
  }
  const record = (id: SessionId, value: Partial<SessionReadState> = {}): SessionReadState => ({
    sessionId: id, completedTurn: 1, failed: false, readTurn: 0, manualUnread: false, ...value,
  })
  const setArchives = (archivedSessionIds: readonly SessionId[]): void => {
    workspaces.set({ ...workspaces.getSnapshot(), archivedSessionIds })
  }
  return { ctx, list, workspaces, setArchives, pending, status, update, row, record }
}

it('counts only listed, unarchived ordinary Sessions whose latest completion is unread', () => {
  const b = bench()
  const listed = sessionId('listed')
  const child = sessionId('child')
  const pending = sessionId('pending')
  b.row(listed)
  b.row(child, { origin: 'subagent', parentId: listed })
  b.row(pending)
  const statuses = new Map([
    [listed, { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
    [child, { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
  ])
  expect(sessionAttentionCount(b.list.getSnapshot(), statuses, new Set())).toBe(1)
  expect(sessionAttentionCount(b.list.getSnapshot(), statuses, new Set([listed]))).toBe(0)
  expect(sessionAttentionCount(b.list.getSnapshot(), new Map(), new Set())).toBe(0)
})

it('reports the unread completion count and lowers it when the Session is read', async () => {
  const b = bench()
  const id = sessionId('finished')
  b.row(id)
  await installDesktopBadge(b.ctx, b.status)
  expect(b.update).toHaveBeenLastCalledWith(0)
  b.status.reading.replace([b.record(id)])
  expect(b.update).toHaveBeenLastCalledWith(1)
  b.status.reading.replace([b.record(id, { readTurn: 1 })])
  expect(b.update).toHaveBeenLastCalledWith(0)
  expect(b.update).toHaveBeenCalledTimes(3)
})

it.each(['approval', 'plan-review', 'question'] as const)(
  'badges a running Session with pending interaction %s and clears when it settles',
  async (kind) => {
    const b = bench()
    const id = sessionId('waiting')
    b.row(id, { running: true })
    await installDesktopBadge(b.ctx, b.status)

    b.pending.set(new Map([[id, interaction(id, kind)]]))
    expect(b.update.mock.calls).toEqual([[0], [1]])

    b.pending.set(new Map())
    expect(b.update.mock.calls).toEqual([[0], [1], [0]])
  },
)

it('counts a Session with both reminders once until both are cleared', async () => {
  const b = bench()
  const waiting = sessionId('waiting')
  const finished = sessionId('finished')
  b.row(waiting)
  b.row(finished)
  await installDesktopBadge(b.ctx, b.status)

  b.pending.set(new Map([[waiting, interaction(waiting, 'approval')]]))
  b.status.reading.replace([b.record(waiting), b.record(finished)])
  expect(b.update.mock.calls).toEqual([[0], [1], [2]])

  b.status.reading.replace([b.record(waiting, { readTurn: 1 }), b.record(finished)])
  expect(b.update.mock.calls).toEqual([[0], [1], [2]])

  b.pending.set(new Map())
  expect(b.update.mock.calls).toEqual([[0], [1], [2], [1]])
})

it('excludes pending interactions in archived, unlisted, and subagent Sessions', async () => {
  const b = bench()
  const archived = sessionId('archived')
  const child = sessionId('child')
  const unlisted = sessionId('unlisted')
  b.row(archived)
  b.row(child, { origin: 'subagent', parentId: archived })
  b.setArchives([archived])
  await installDesktopBadge(b.ctx, b.status)

  b.pending.set(new Map([
    [archived, interaction(archived, 'plan-review')],
    [child, interaction(child, 'approval')],
    [unlisted, interaction(unlisted, 'question')],
  ]))
  expect(b.update.mock.calls).toEqual([[0]])

  b.setArchives([])
  expect(b.update.mock.calls).toEqual([[0], [1]])
})

it('ignores completions of Sessions the workspace does not list', async () => {
  const b = bench()
  const listed = sessionId('listed')
  b.row(listed)
  await installDesktopBadge(b.ctx, b.status)
  b.status.reading.replace([b.record(sessionId('subagent'))])
  expect(b.update).toHaveBeenCalledTimes(1)
  expect(b.update).toHaveBeenLastCalledWith(0)
})

it('keeps a subagent Session completion off the badge', async () => {
  const b = bench()
  const parent = sessionId('parent')
  const child = sessionId('child')
  b.row(parent)
  b.row(child, { origin: 'subagent', parentId: parent })
  await installDesktopBadge(b.ctx, b.status)
  // The catalog lists the child, but no main view ever reads it.
  b.status.reading.replace([b.record(child)])
  expect(b.update).toHaveBeenCalledTimes(1)
  expect(b.update).toHaveBeenLastCalledWith(0)
  b.status.reading.replace([b.record(child), b.record(parent)])
  expect(b.update).toHaveBeenLastCalledWith(1)
})

it('updates the badge when unread Sessions are archived or unarchived', async () => {
  const b = bench()
  const archived = sessionId('archived')
  const active = sessionId('active')
  b.row(archived)
  b.row(active)
  b.status.reading.replace([b.record(archived), b.record(active)])
  b.setArchives([archived])
  await installDesktopBadge(b.ctx, b.status)
  expect(b.update).toHaveBeenLastCalledWith(1)

  b.setArchives([archived, active])
  expect(b.update).toHaveBeenLastCalledWith(0)

  b.setArchives([])
  expect(b.update).toHaveBeenLastCalledWith(2)
  expect(b.update).toHaveBeenCalledTimes(3)
})

it('reports zero until the workspace archive baseline arrives', async () => {
  const b = bench('pending')
  const archived = sessionId('archived')
  const active = sessionId('active')
  b.row(archived)
  b.row(active)
  await installDesktopBadge(b.ctx, b.status)
  b.status.reading.replace([b.record(archived), b.record(active)])
  expect(b.update).toHaveBeenCalledExactlyOnceWith(0)

  b.workspaces.set({ ...b.workspaces.getSnapshot(), phase: 'ready', archivedSessionIds: [archived] })
  expect(b.update.mock.calls).toEqual([[0], [1]])
})

it('counts explicit unread marks and sessions that appear after the completion', async () => {
  const b = bench()
  await installDesktopBadge(b.ctx, b.status)
  b.status.reading.replace([b.record(sessionId('later'), { readTurn: 1, manualUnread: true })])
  expect(b.update).toHaveBeenLastCalledWith(0)
  b.row(sessionId('later'))
  expect(b.update).toHaveBeenLastCalledWith(1)
})

it('republishes only when the count changes', async () => {
  const b = bench()
  const first = sessionId('first')
  const second = sessionId('second')
  b.row(first)
  b.row(second)
  await installDesktopBadge(b.ctx, b.status)
  b.status.reading.replace([b.record(first)])
  const published = b.update.mock.calls.length
  b.status.reading.replace([b.record(first), b.record(second)])
  expect(b.update).toHaveBeenCalledTimes(published + 1)
  expect(b.update).toHaveBeenLastCalledWith(2)
  // A further reading change that keeps the count republishes nothing.
  b.status.reading.replace([b.record(first, { failed: true }), b.record(second)])
  expect(b.update).toHaveBeenCalledTimes(published + 1)
})

it('keeps no badge without a Desktop bridge', () => {
  const b = bench()
  Reflect.deleteProperty(window, 'dshDesktop')
  const id = sessionId('finished')
  b.row(id)
  expect(() => { installDesktopBadge(b.ctx, b.status) }).not.toThrow()
  b.status.reading.replace([b.record(id)])
  expect(b.update).not.toHaveBeenCalled()
})

it('removes the badge when the plugin is disposed', async () => {
  const b = bench()
  const id = sessionId('finished')
  b.row(id)
  await installDesktopBadge(b.ctx, b.status)
  b.status.reading.replace([b.record(id)])
  expect(b.update).toHaveBeenLastCalledWith(1)
  await b.ctx.fiber.dispose()
  expect(b.update).toHaveBeenLastCalledWith(0)
  b.setArchives([id])
  b.setArchives([])
  expect(b.update.mock.calls).toEqual([[0], [1], [0]])
})
