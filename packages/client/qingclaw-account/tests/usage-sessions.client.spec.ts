/** Usage links must never activate unknown Sessions or read conversation contents. */
import { describe, expect, it, vi } from 'vitest'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { createUsageSessions } from '../src/client/usage-sessions.ts'

const id = 'local-abc' as SessionSummary['id']
const other = 'local-abcd' as SessionSummary['id']
const row: SessionSummary = {
  id, title: '  合同审查  ', displayTitle: '合同审查', cwd: '/private/case', blank: false,
  running: false, retainedBy: {}, updatedAt: 1,
}
const sessions: SessionListState = {
  phase: 'ready', ids: [id], byId: { [id]: row }, projectionsBySession: {},
}
const workspace: WorkspaceSnapshot['items'][number] = {
  workspaceId: 'group' as WorkspaceSnapshot['items'][number]['workspaceId'],
  defaultEnvironmentId: 'default' as WorkspaceSnapshot['items'][number]['defaultEnvironmentId'],
  title: '法律服务', sessionIds: [id], path: '/private/case', createdAt: '', updatedAt: '',
}
const workspaces: WorkspaceSnapshot = {
  phase: 'ready', state: 'idle', items: [workspace], archivedSessionIds: [], pinnedSessionIds: [], error: null,
}

function feed<T>(value: T) {
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    update(next: T) {
      value = next
      for (const fn of listeners) fn()
    },
    listeners,
  }
}

function fixture() {
  const list = feed(sessions)
  const groups = feed(workspaces)
  const services = feed(true)
  const openSession = vi.fn()
  const refresh = vi.fn<(key: SessionSummary['id']) => Promise<void>>()
  const catalog = createUsageSessions({
    sessions: () => services.getSnapshot() ? list : undefined,
    workspaces: () => services.getSnapshot() ? groups : undefined,
    navigation: () => services.getSnapshot() ? { openSession } : undefined,
    refresh,
    defaultWorkspace: () => '默认工作区',
    watch: listener => services.subscribe(listener),
  })
  return { list, groups, services, openSession, refresh, catalog }
}

describe('usage Session labels and links', () => {
  it('reads the exact title of an unopened Session and navigates only on demand', () => {
    const { catalog, openSession } = fixture()
    const lookup = catalog.getSnapshot()
    expect(catalog.getSnapshot()).toBe(lookup)
    expect(lookup(id)).toEqual({ title: '合同审查', workspace: '法律服务', archived: false, openable: true })
    expect(lookup(id)).toBe(lookup(id))
    for (const value of ['', other, 'local', 'LOCAL-ABC', 'constructor', '__proto__']) {
      expect(lookup(value)).toBeUndefined()
      expect(catalog.openSession(value)).toBe(false)
    }
    expect(openSession).not.toHaveBeenCalled()
    expect(catalog.openSession(id)).toBe(true)
    expect(openSession).toHaveBeenCalledExactlyOnceWith(id)
  })

  it('replaces pending, empty and renamed titles without another usage read', () => {
    const { catalog, list, groups } = fixture()
    list.update({ ...sessions, phase: 'pending' })
    const listener = vi.fn()
    const stop = catalog.subscribe(listener)
    expect(catalog.getSnapshot()(id)).toBeUndefined()
    expect(catalog.openSession(id)).toBe(false)
    list.update({ ...sessions, byId: { [id]: { ...row, title: ' ', displayTitle: '/private/case' } } })
    const untitled = catalog.getSnapshot()
    expect(untitled(id)).toEqual({ workspace: '法律服务', archived: false, openable: true })
    list.update(sessions)
    expect(catalog.getSnapshot()(id)?.title).toBe('合同审查')
    expect(untitled(id)?.title).toBeUndefined()
    groups.update({ ...workspaces, items: [{ ...workspace, title: 'default-workspace' }] })
    expect(catalog.getSnapshot()(id)?.workspace).toBe('默认工作区')
    expect(listener).toHaveBeenCalledTimes(3)
    stop()
    expect(list.listeners.size + groups.listeners.size).toBe(0)
  })

  it('keeps settings open when the local navigation service refuses to reveal the Session', () => {
    const { openSession, catalog } = fixture()
    openSession.mockImplementation(() => { throw new Error('unavailable') })
    expect(catalog.openSession(id)).toBe(false)
  })

  it('keeps paths and fallback identifiers out of labels, even if no Workspace owns the Session', () => {
    const { catalog, list, groups } = fixture()
    list.update({ ...sessions, byId: { [id]: { ...row, title: id } } })
    for (const items of [[], [{ ...workspace, title: workspace.path }], [{ ...workspace, sessionIds: [other] }]]) {
      groups.update({ ...workspaces, items })
      expect(catalog.getSnapshot()(id)).toEqual({ archived: false, openable: true })
    }
  })

  it('fills only missing local projections once and observes the result without opening a conversation', async () => {
    const { catalog, list, refresh, openSession } = fixture()
    const controller = new AbortController()
    catalog.prepare([id, other], 20, controller.signal)
    expect(refresh).not.toHaveBeenCalled()
    list.update({ ...sessions, byId: { [id]: { ...row, title: '' } } })
    refresh.mockImplementation(async () => { list.update(sessions) })
    const listener = vi.fn()
    const stop = catalog.subscribe(listener)
    catalog.prepare([id, other, id], 20, controller.signal)
    await Promise.resolve()
    expect(refresh).toHaveBeenCalledExactlyOnceWith(id)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(catalog.getSnapshot()(id)?.title).toBe('合同审查')
    expect(openSession).not.toHaveBeenCalled()
    stop()
  })

  it('skips known untitled, migrating and already loading local rows', async () => {
    const { catalog, list, refresh } = fixture()
    const blankTitle = { ...row, title: '' }
    const controller = new AbortController()
    for (const snapshot of [
      { ...sessions, byId: { [id]: { ...blankTitle, formatStatus: 'migration-required' } } },
      { ...sessions, byId: { [id]: blankTitle }, projectionsBySession: { [id]: { values: { title: null }, state: 'idle', error: null } } },
      { ...sessions, byId: { [id]: blankTitle }, projectionsBySession: { [id]: { values: {}, state: 'loading', error: null } } },
    ] satisfies SessionListState[]) {
      list.update(snapshot)
      catalog.prepare([id], 20, controller.signal)
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    expect(refresh).not.toHaveBeenCalled()
  })

  it('bounds concurrent page reads, tolerates failures and stops queued work after navigation', async () => {
    const { catalog, list, refresh } = fixture()
    const ids = Array.from({ length: 30 }, (_, i) => `bill-${i}` as SessionSummary['id'])
    list.update({ ...sessions, ids, byId: Object.fromEntries(ids.map(key => [key, { ...row, id: key, title: '' }])) })
    const controller = new AbortController()
    const pending = Promise.withResolvers<undefined>()
    refresh.mockImplementation(() => pending.promise)
    catalog.prepare(ids, 20, controller.signal)
    await Promise.resolve()
    expect(refresh).toHaveBeenCalledTimes(2)
    controller.abort()
    pending.reject(new Error('projection unavailable'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(refresh).toHaveBeenCalledTimes(2)
    refresh.mockReset().mockResolvedValue(undefined)
    catalog.prepare(ids, 20, new AbortController().signal)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(refresh).toHaveBeenCalledTimes(20)
  })

  it.each([
    { ...sessions, ids: [] },
    { ...sessions, byId: {} },
    { ...sessions, byId: { [id]: { ...row, id: other } } },
    { ...sessions, byId: { [id]: { ...row, blank: true } } },
    { ...sessions, byId: { [id]: { ...row, origin: 'subagent' } } },
    { ...sessions, byId: { [id]: { ...row, origin: 'side' } } },
  ] satisfies SessionListState[])('rejects detached and hidden entries at click time %#', (changed) => {
    const { catalog, list, openSession } = fixture()
    expect(catalog.getSnapshot()(id)?.openable).toBe(true)
    list.update(changed)
    expect(catalog.openSession(id)).toBe(false)
    expect(catalog.getSnapshot()(id)).toBeUndefined()
    expect(openSession).not.toHaveBeenCalled()
  })

  it.each([
    { ...workspaces, phase: 'pending' },
    { ...workspaces, state: 'loading' },
    { ...workspaces, state: 'error' },
    { ...workspaces, archivedSessionIds: [id] },
  ] satisfies WorkspaceSnapshot[])('disables navigation if archive data changes after rendering %#', (changed) => {
    const { catalog, groups, openSession } = fixture()
    expect(catalog.getSnapshot()(id)?.openable).toBe(true)
    groups.update(changed)
    expect(catalog.openSession(id)).toBe(false)
    expect(catalog.getSnapshot()(id)).toMatchObject({
      openable: false, archived: changed.archivedSessionIds.length > 0, title: '合同审查',
    })
    expect(openSession).not.toHaveBeenCalled()
  })

  it('follows optional services as they arrive and unload, disposing all subscriptions', () => {
    const { catalog, list, groups, services } = fixture()
    services.update(false)
    const listener = vi.fn()
    const stop = catalog.subscribe(listener)
    expect(catalog.getSnapshot()(id)).toBeUndefined()
    services.update(true)
    expect(catalog.getSnapshot()(id)?.openable).toBe(true)
    list.update({ ...sessions, ids: [] })
    services.update(false)
    expect(catalog.openSession(id)).toBe(false)
    list.update(sessions)
    expect(listener).toHaveBeenCalledTimes(3)
    stop()
    expect(services.listeners.size + list.listeners.size + groups.listeners.size).toBe(0)
  })
})
