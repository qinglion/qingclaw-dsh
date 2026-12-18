// @vitest-environment jsdom
/** Background billing warning and the explicit Session-local batch stop. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { JobView } from '@deepseek-ai/dsh-api-job-controller/client'
import type { SessionListState, SessionProjectionSnapshot, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { BackgroundTasks, type BackgroundTasksProps } from '../src/client/BackgroundTasks.tsx'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)
const id = (value: string) => value as SessionId
const root = id('main')
const active = id('active')
const parked = id('parked')
const workflow = (over: Partial<JobView> = {}): JobView => ({
  kind: 'workflow', id: 'flow' as JobView['id'], label: 'review', owner: root, startedAt: 1,
  status: 'running', output: { earliest: 0, total: 0 }, ...over,
})
const child = (key: SessionId) => ({ id: key, mode: 'continuable' as const, label: key, createdAt: 1 })
const projection = (values: SessionProjectionSnapshot['values']): SessionProjectionSnapshot => ({
  state: 'ready', values, error: null,
})
const list: SessionListState = {
  ids: [root], phase: 'ready', byId: {},
  projectionsBySession: {
    [root]: projection({ subagentCatalog: [
      child(active), child(active), child(id('quiet')), { id: id('ci'), mode: 'external', name: 'ci', createdAt: 2 },
    ] }),
    [active]: projection({ subagentCatalog: [child(parked), child(root)] }),
    [id('other')]: projection({ subagentCatalog: [child(id('elsewhere'))] }),
    [id('quiet')]: projection({ inbox: { 'next-turn': [], 'next-step': [{ source: { kind: 'subagent-settled' } }] } }),
    [parked]: projection({ inbox: { 'next-turn': [{ source: { kind: 'user' } }], 'next-step': [] } }),
  },
}
function mount(start: Partial<SessionSnapshot> = {}, rows: JobView[] = []) {
  const sessions = createSnapshotStore(list)
  const jobs = createSnapshotStore<readonly JobView[]>(rows)
  const openTurn = createSnapshotStore<number | undefined>(3)
  const status = createSnapshotStore<SessionStatusSnapshot>(new Map([active, id('ci'), id('elsewhere')].map(key => [
    key, { running: true, pendingInteraction: undefined, completionUnread: false, completionFailed: false },
  ])))
  const stop = vi.fn<BackgroundTasksProps['stop']>().mockResolvedValue(true)
  const element = (over: Partial<SessionSnapshot>) => {
    const session = { sessionId: root, running: false, openState: 'open', subagent: null, ...over } as SessionSnapshot
    const props = {
      session, useSessions: bindSnapshotSelector(sessions), useSessionStatus: bindSnapshotSelector(status),
      useJobs: bindSnapshotSelector(jobs), useOpenTurn: bindSnapshotSelector(openTurn), t: makeTranslate(en), stop,
    } as BackgroundTasksProps
    return <BackgroundTasks {...props} />
  }
  const view = render(element(start))
  return { stop, status, jobs, sessions, openTurn, show: (next: Partial<SessionSnapshot>) => { view.rerender(element(next)) } }
}

describe('BackgroundTasks', () => {
  it('warns during and after the turn without auto-stopping, and follows queued work', () => {
    const { stop, show, sessions, status } = mount({ running: true })
    expect(screen.getByRole('status').textContent).toBe(en['background.children'].replace('{count}', '2'))
    expect(screen.getByRole('button', { name: en['background.stopTurn'] })).toBeTruthy()
    show({ subagent: { address: { mode: 'continuable', parentSessionId: id('other'), childSessionId: root } } })
    expect(screen.queryByRole('status')).toBeNull()
    show({})
    expect(screen.getByRole('status').textContent).toBe(en['background.notice'])
    act(() => { status.set(new Map()) })
    expect(screen.getByRole('status')).toBeTruthy()
    const clear = () => { sessions.set({ ...list, projectionsBySession: { ...list.projectionsBySession, [parked]: projection({}) } }) }
    act(clear)
    expect(screen.queryByRole('status')).toBeNull()
    act(() => { sessions.set({ ...list, projectionsBySession: {
      ...list.projectionsBySession,
      [parked]: projection({ inbox: { 'next-turn': [], 'next-step': [{ source: { kind: 'agent-message' } }] } }),
    } }) })
    expect(screen.getByRole('status')).toBeTruthy()
    expect(stop).not.toHaveBeenCalled()
  })

  it('hides the action during ordinary turns without background work or with only unrelated jobs', () => {
    const { stop, sessions } = mount({ running: true }, [workflow({ kind: 'bash' }), workflow({ owner: id('other') })])
    act(() => { sessions.set({ ...list, projectionsBySession: {} }) })
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
    expect(stop).not.toHaveBeenCalled()
  })

  it('only on click, cancels the turn before its workflow, then its children, across the idle transition', async () => {
    const { stop, show } = mount({ running: true }, [workflow()])
    expect(screen.getByRole('status').textContent).toBe(en['background.workflows'])
    const cancel = Promise.withResolvers<boolean>()
    const kill = Promise.withResolvers<boolean>()
    stop.mockReturnValueOnce(cancel.promise).mockReturnValueOnce(kill.promise)
    expect(stop).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: en['background.stopTurn'] }))
    expect(stop.mock.calls).toEqual([[{ kind: 'turn', id: root, turn: 3 }]])
    show({})
    expect(screen.getByRole('button').hasAttribute('disabled')).toBe(true)
    await act(async () => { cancel.resolve(true) })
    expect(stop.mock.calls.slice(1)).toEqual([[{ kind: 'workflow', id: 'flow' }]])
    await act(async () => { kill.resolve(true) })
    expect(stop.mock.calls.slice(2)).toEqual([[{ kind: 'child', id: active }], [{ kind: 'child', id: parked }]])
  })

  it('defers all background stops after turn cancellation fails and retries only the original turn', async () => {
    const { stop, openTurn } = mount({ running: true }, [workflow()])
    stop.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('disconnected'))
    await act(async () => { fireEvent.click(screen.getByRole('button')) })
    expect(stop.mock.calls).toEqual([[{ kind: 'turn', id: root, turn: 3 }]])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.retry })) })
    expect(stop.mock.calls.slice(1)).toEqual([[{ kind: 'turn', id: root, turn: 3 }]])
    act(() => { openTurn.set(4) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.retry })) })
    expect(stop.mock.calls.slice(2)).toEqual([
      [{ kind: 'workflow', id: 'flow' }], [{ kind: 'child', id: active }], [{ kind: 'child', id: parked }],
    ])
  })

  it('stops the owned workflow first, then only this root’s live and parked children once each', async () => {
    const { stop } = mount({}, [
      workflow(), workflow({ owner: id('other') }), workflow({ kind: 'bash' }), workflow({ status: 'completed' }),
    ])
    const gate = Promise.withResolvers<boolean>()
    stop.mockReturnValueOnce(gate.promise)
    const button = screen.getByRole('button', { name: en['background.stop'] })
    fireEvent.click(button)
    expect(button.hasAttribute('disabled')).toBe(true)
    fireEvent.click(button)
    expect(stop.mock.calls).toEqual([[{ kind: 'workflow', id: 'flow' }]])
    await act(async () => { gate.resolve(true) })
    expect(stop.mock.calls.slice(1)).toEqual([[{ kind: 'child', id: active }], [{ kind: 'child', id: parked }]])
  })

  it('leaves children intact until the workflow accepts the stop, preventing the next queued call', async () => {
    const { stop } = mount({}, [workflow()])
    stop.mockResolvedValueOnce(false)
    await act(async () => { fireEvent.click(screen.getByRole('button')) })
    expect(stop.mock.calls).toEqual([[{ kind: 'workflow', id: 'flow' }]])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.retry })) })
    expect(stop.mock.calls.slice(1)).toEqual([
      [{ kind: 'workflow', id: 'flow' }], [{ kind: 'child', id: active }], [{ kind: 'child', id: parked }],
    ])
  })

  it('retries only failures and isolates late results', async () => {
    const { stop, show } = mount({}, [workflow()])
    stop.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('disconnected'))
    await act(async () => { fireEvent.click(screen.getByRole('button')) })
    expect(screen.getByRole('status').textContent).toBe(en['background.failed'])
    const gate = Promise.withResolvers<boolean>()
    stop.mockReturnValueOnce(gate.promise)
    fireEvent.click(screen.getByRole('button', { name: en.retry }))
    show({ sessionId: id('other') })
    await act(async () => { gate.resolve(false) })
    expect(stop.mock.calls.slice(3)).toEqual([[{ kind: 'child', id: parked }]])
    expect(screen.getByRole('status').textContent).toBe(en['background.notice'])
  })

  it('also exposes a workflow that has no published children yet', async () => {
    const { sessions, jobs } = mount({}, [workflow()])
    act(() => { sessions.set({ ...list, projectionsBySession: {} }) })
    expect(screen.getByRole('button')).toBeTruthy()
    act(() => { jobs.set([workflow({ status: 'stopping' })]) })
    expect(screen.queryByRole('status')).toBeNull()
  })
})
