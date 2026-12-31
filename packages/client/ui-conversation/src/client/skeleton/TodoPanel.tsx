import { useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
// The domain's client-namespace pure-type outlet: one import edge delivers
// the `todos` projection-key merge (single source, no consumer-side restated
// declare) and the payload type. Type-only by construction — the outlet is
// free of host value imports, so no host Context merge enters this program.
import type { TodoItem } from '@deepseek-ai/dsh-tool-todo/client'
import {
  IconChecklistOutlineRegular, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular, StateDot,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConversationTimelineSnapshot } from '../contract/conversation.ts'
import { NS } from '../locales.ts'
import css from './TodoPanel.module.css'

type TodoStop = 'quota' | 'held' | 'ended'
type DisplayStatus = TodoItem['status'] | 'paused' | 'unfinished'

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationViewSnapshotMap {
    /** The latest turn's terminal state, independent of the visible transcript view. */
    'todo-turn': TodoStop
  }
}

/** Read the same turn boundary on live updates and when opening a saved session. */
function todoStop({ timeline }: { timeline: ConversationTimelineSnapshot }): TodoStop | undefined {
  const latest = timeline.turnOrder.at(-1)
  const reason = latest === undefined ? undefined : timeline.turns.get(latest)?.end?.data.reason
  if (!reason) return undefined
  if (reason.kind === 'error') {
    if (reason.error.code === 'ACCOUNT_QUOTA') return 'quota'
    if (reason.error.code === 'ACCOUNT_QUOTA_HELD') return 'held'
  }
  return 'ended'
}

export interface TodoPanelProps {
  /** Only a running turn can display a live todo marker. */
  phase: TodoStop | 'running'
  /** The session's current plan (empty renders nothing) — selected by the dock adapter. */
  todos: readonly TodoItem[]
  /** The dock entry's locale seat, passed down as a plain prop. */
  t: TodoDockProps['t']
}

/** Local exhaustiveness helper — client packages do not depend on `dsh-llm`. */
/* v8 ignore next 3 -- closed-union backstop; only reached if status is forged */
function assertNever(value: never): never {
  throw new Error(`unreachable todo status: ${String(value)}`)
}

/** Map Todo lifecycle state onto the shared compact status language. */
function statusDotState(status: DisplayStatus): StateDotState {
  switch (status) {
    case 'completed': return 'done'
    case 'in_progress': return 'ongoing'
    case 'paused': return 'warning'
    case 'unfinished':
    case 'pending': return 'idle'
    /* v8 ignore next -- closed TodoItem status union */
    default: return assertNever(status)
  }
}

/** Return the localized status announced beside one decorative marker. */
function statusLabel(status: DisplayStatus, t: TodoPanelProps['t']): string {
  switch (status) {
    case 'completed': return t('todo.status.completed')
    case 'in_progress': return t('todo.status.inProgress')
    case 'paused': return t('todo.status.paused')
    case 'unfinished': return t('todo.status.unfinished')
    case 'pending': return t('todo.status.pending')
    /* v8 ignore next -- closed TodoItem status union */
    default: return assertNever(status)
  }
}

/** Header summary: "·"-joined per-status counts; zero-count segments are omitted as noise (a non-empty list keeps at least one). */
function progressLabel(done: number, active: number, { todos, phase, t }: TodoPanelProps): string {
  if (phase !== 'running' && done < todos.length) {
    return [
      ...done > 0 ? [t('todo.progress.done', { done })] : [],
      t('todo.progress.unfinished', { count: todos.length - done }),
    ].join('\u2002·\u2002')
  }
  const pending = todos.length - done - active
  // En spaces (U+2002): HTML collapses runs of ASCII spaces, so widening the
  // separator breathing room needs a literal wide space.
  return [
    ...done > 0 ? [t('todo.progress.done', { done })] : [],
    ...active > 0 ? [t('todo.progress.active', { active })] : [],
    ...pending > 0 ? [t('todo.progress.pending', { pending })] : [],
  ].join('\u2002·\u2002')
}

export function TodoPanel(props: TodoPanelProps) {
  const { todos, t, phase } = props
  const [collapsed, setCollapsed] = useState(true)
  if (todos.length === 0) return null
  const done = todos.filter(item => item.status === 'completed').length
  const active = todos.filter(item => item.status === 'in_progress').length
  const paused = done < todos.length && (phase === 'quota' || phase === 'held')
  const displayStatus = (item: TodoItem): DisplayStatus => {
    if (item.status !== 'in_progress' || phase === 'running') return item.status
    return paused ? 'paused' : 'unfinished'
  }

  return (
    <section className={css.root} data-testid="todo-panel" aria-label={t('todo.title')}>
      <div className={css.body}>
        <button
          type="button"
          className={css.header}
          aria-expanded={!collapsed}
          onClick={() => { setCollapsed(v => !v) }}
        >
          <span className={css.lead} aria-hidden><IconChecklistOutlineRegular /></span>
          <span className={css.title}>{t('todo.title')}</span>
          <span className={css.progress} aria-live="polite" aria-atomic="true">
            {paused && <span className={css.pause}>{t(phase === 'quota' ? 'todo.pause.quota' : 'todo.pause.held')}</span>}
            {progressLabel(done, active, props)}
          </span>
          <span className={css.chevron} aria-hidden>
            {collapsed ? <IconChevronUpOutlineRegular /> : <IconChevronDownOutlineRegular />}
          </span>
        </button>
        {!collapsed && (
          <ul className={css.list}>
            {todos.map((item) => {
              const status = displayStatus(item)
              return (
                <li key={item.content} className={css.item} data-status={status}>
                  <span className={css.glyph} role="img" aria-label={statusLabel(status, t)}>
                    <StateDot state={statusDotState(status)} />
                  </span>
                  <span className={css.content}>{item.content}</span>
                  {status === 'paused' && <span className={css.pausedItem}>{t('todo.status.paused')}</span>}
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </section>
  )
}

interface TodoDockInjected {
  readonly hooks: { readonly todoTurn: HostObservable<TodoStop | undefined> }
}

/** Props for the projected todo dock. */
export type TodoDockProps = PropsRuntime<'conversation.input.dock'> & PropsLocale<'conversation'> & InjectFace<TodoDockInjected>

/** Renders the current todo projection, or nothing when it is absent. */
export function TodoDock({ useProjection, useSession, useTodoTurn, t }: TodoDockProps) {
  const todos = useProjection('todos')
  const running = useSession(session => session.running)
  const stop = useTodoTurn(value => value)
  return <TodoPanel todos={todos ?? []} phase={stop ?? (running ? 'running' : 'ended')} t={t} />
}

/** Registers the projected todo dock. */
export const todoDockEntry = {
  name: 'conversation-todo-dock',
  inject: ['slots', 'uiConversation'],
  apply(ctx: Context): void {
    ctx.uiConversation.views.register({
      target: 'todo-turn',
      create: () => ({ empty: undefined, replace: todoStop, apply: todoStop }),
    })
    ctx.slots.inject('conversation.input.dock', () =>
      ctx.slots.register({
        name: 'conversation.input.dock', id: 'todo', order: 0, locale: NS,
        inject: (sessionId): TodoDockInjected => ({
          hooks: { todoTurn: ctx.uiConversation.binding(sessionId).target('todo-turn') },
        }),
      }, TodoDock))
  },
}
