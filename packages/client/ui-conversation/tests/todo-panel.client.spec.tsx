// @vitest-environment jsdom
/**
 * Todo display acceptance: the TodoPanel plan strip (empty-hidden, status rows
 * including several `in_progress` at once, collapse), and its TodoDock
 * adapter (selects the plan off the session snapshot and follows changes).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { bindSnapshotSelector, makeTranslate, sessionSnapshot } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { TodoItem } from '@deepseek-ai/dsh-tool-todo/client'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TodoDockProps, TodoPanelProps } from '../src/client/skeleton/TodoPanel.tsx'
import { TodoDock, TodoPanel, todoDockEntry } from '../src/client/skeleton/TodoPanel.tsx'
import { NS, zh } from '../src/client/locales.ts'

const t: TodoDockProps['t'] = makeTranslate(zh, commonZh)

afterEach(cleanup)

const LIST: TodoItem[] = [
  { content: '搭骨架', status: 'completed' },
  { content: '写组件', status: 'in_progress' },
  { content: '补测试', status: 'pending' },
]

/** A parallel plan: three tasks running at once (concurrent subagents). */
const PARALLEL: TodoItem[] = [
  { content: '搭骨架', status: 'completed' },
  { content: '写组件', status: 'in_progress' },
  { content: '跑后台构建', status: 'in_progress' },
  { content: '读源码', status: 'in_progress' },
  { content: '补测试', status: 'pending' },
]

describe('TodoPanel', () => {
  it('renders nothing while the list is empty', () => {
    const { container } = render(<TodoPanel phase="running" todos={[]} t={t} />)
    expect(container.innerHTML).toBe('')
  })

  it('starts collapsed with the per-status count summary visible', () => {
    render(<TodoPanel phase="running" todos={LIST} t={t} />)
    expect(screen.getByTestId('todo-panel')).toBeTruthy()
    expect(screen.getByText('任务')).toBeTruthy()
    expect(screen.getByText('1 已完成 · 1 进行中 · 1 待处理')).toBeTruthy()
    expect(screen.getByRole('button', { expanded: false })).toBeTruthy()
    expect(screen.queryByRole('list')).toBeNull()
  })

  it('omits the completed segment while nothing is done yet', () => {
    render(<TodoPanel phase="running" todos={[
      { content: '写组件', status: 'in_progress' },
      { content: '补测试', status: 'pending' },
    ]} t={t} />)
    expect(screen.getByText('1 进行中 · 1 待处理')).toBeTruthy()
    expect(screen.queryByText(/已完成/)).toBeNull()
  })

  it('expands to show one row per item with its status glyph', () => {
    render(<TodoPanel phase="running" todos={LIST} t={t} />)
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    const items = screen.getAllByRole('listitem')
    expect(items.map(li => li.getAttribute('data-status'))).toEqual(['completed', 'in_progress', 'pending'])
    expect(screen.getByText('搭骨架')).toBeTruthy()
    expect(screen.getByText('写组件')).toBeTruthy()
    expect(items.map(li => li.querySelector('[data-state]')?.getAttribute('data-state')))
      .toEqual(['done', 'ongoing', 'idle'])
    expect(screen.getAllByRole('img').map(node => node.getAttribute('aria-label')))
      .toEqual(['已完成', '进行中', '待处理'])
  })

  it('collapse hides an expanded list; expand restores; header keeps the count summary', () => {
    render(<TodoPanel phase="running" todos={LIST} t={t} />)
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    const header = screen.getByRole('button', { expanded: true })
    fireEvent.click(header)
    expect(screen.queryByRole('list')).toBeNull()
    // Collapsed header is title + progress only (no in-progress content hint).
    expect(screen.getByText('1 已完成 · 1 进行中 · 1 待处理')).toBeTruthy()
    expect(screen.queryByText('写组件')).toBeNull()
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
  })

  it('marks every parallel active item, and counts them all in the header', () => {
    render(<TodoPanel phase="running" todos={PARALLEL} t={t} />)
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    // An unconditional in-progress cap would make this list unreachable: three
    // items carry the in-progress glyph at once, and the header counts all three.
    const statuses = screen.getAllByRole('listitem').map(li => li.getAttribute('data-status'))
    expect(statuses.filter(s => s === 'in_progress')).toHaveLength(3)
    expect(screen.getByText('跑后台构建')).toBeTruthy()
    expect(screen.getByText('读源码')).toBeTruthy()
    expect(screen.getByText('1 已完成 · 3 进行中 · 1 待处理')).toBeTruthy()
  })

  it('an all-completed list collapses the summary to the done count alone', () => {
    render(<TodoPanel phase="running" todos={[{ content: '都完了', status: 'completed' }]} t={t} />)
    expect(screen.getByRole('button', { expanded: false })).toBeTruthy()
    expect(screen.queryByText('都完了')).toBeNull()
    expect(screen.getByText('1 已完成')).toBeTruthy()
    expect(screen.queryByText(/进行中|待处理/)).toBeNull()
  })
})

interface DockState {
  value: readonly TodoItem[] | null | undefined
  running: boolean
  stop?: Exclude<TodoPanelProps['phase'], 'running'>
}

function dockProps(store: ReturnType<typeof createSnapshotStore<DockState>>): TodoDockProps {
  const useDock = bindSnapshotSelector(store)
  const base = sessionSnapshot(SessionId('test-todo'))
  const useProjection = ((_key: string) => useDock(state => state.value)) as TodoDockProps['useProjection']
  const useSession: TodoDockProps['useSession'] = select => useDock(state => select({ ...base, running: state.running }))
  const useTodoTurn: TodoDockProps['useTodoTurn'] = select => useDock(state => select(state.stop))
  return { useProjection, useSession, useTodoTurn, t } as TodoDockProps
}

describe('TodoDock', () => {
  it('reads the host-computed todos projection and follows pushed updates', () => {
    const store = createSnapshotStore<DockState>({ value: undefined, running: true })
    render(<TodoDock {...dockProps(store)} />)
    // Capability absent (no baseline/frame yet) renders nothing.
    expect(screen.queryByTestId('todo-panel')).toBeNull()
    act(() => { store.set({ value: LIST, running: true }) })
    expect(screen.getByText('1 已完成 · 1 进行中 · 1 待处理')).toBeTruthy()
    // The pre-first-write whole value (null) retires the strip (the panel owns no data).
    act(() => { store.set({ value: null, running: true }) })
    expect(screen.queryByTestId('todo-panel')).toBeNull()
  })

  it.each([
    ['quota', '额度不足，任务已暂停'],
    ['held', '额度暂被占用，任务已暂停'],
  ] as const)('stops every active marker on %s, even before the session becomes idle', (stop, notice) => {
    const live = { value: PARALLEL, running: true }
    const store = createSnapshotStore<DockState>(live)
    const props = dockProps(store)
    const view = render(<TodoDock {...props} />)
    expect(screen.getByText(/3 进行中/)).toBeTruthy()
    act(() => { store.set({ ...live, stop }) })
    expect(screen.getByRole('button', { expanded: false }).textContent).toContain(notice)
    expect(screen.queryByText(/进行中/)).toBeNull()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getAllByRole('img').map(icon => icon.getAttribute('aria-label')))
      .toEqual(['已完成', '已暂停', '已暂停', '已暂停', '待处理'])
    expect(view.container.querySelector('[data-state="ongoing"]')).toBeNull()
    act(() => { store.set({ ...live, running: false, stop }) })
    expect(screen.getByText(notice)).toBeTruthy()
    act(() => { store.set({ running: true, value: null }) })
    expect(screen.queryByTestId('todo-panel')).toBeNull()
    act(() => { store.set(live) })
    expect(screen.getByText(/3 进行中/)).toBeTruthy()
    expect(screen.queryByText(notice)).toBeNull()
  })

  it('preserves completed items and does not show active work in an idle session', () => {
    const store = createSnapshotStore<DockState>({ value: LIST, running: false })
    const view = render(<TodoDock {...dockProps(store)} />)
    expect(screen.getByText('1 已完成 · 2 未完成')).toBeTruthy()
    fireEvent.click(screen.getByRole('button'))
    expect(view.container.querySelector('[data-state="ongoing"]')).toBeNull()
    expect(screen.getByRole('img', { name: '未完成' })).toBeTruthy()
    act(() => { store.set({ running: false, value: LIST.slice(0, 1), stop: 'quota' }) })
    expect(screen.getByText('1 已完成')).toBeTruthy()
    expect(screen.queryByText(/暂停/)).toBeNull()
  })

  it('registers before the goal and queue entries', () => {
    expect(todoDockEntry.name).toBe('conversation-todo-dock')
    expect(todoDockEntry.inject).toEqual(['slots', 'uiConversation'])
    const register = vi.fn(() => () => undefined)
    const inject = vi.fn((_name: string, callback: () => () => void) => callback())
    todoDockEntry.apply({ slots: { inject, register }, uiConversation: { views: { register: vi.fn() } } } as never)
    expect(inject).toHaveBeenCalledWith('conversation.input.dock', expect.any(Function))
    expect(register).toHaveBeenCalledWith(expect.objectContaining({
      name: 'conversation.input.dock', id: 'todo', order: 0, locale: NS,
    }), TodoDock)
  })
})
