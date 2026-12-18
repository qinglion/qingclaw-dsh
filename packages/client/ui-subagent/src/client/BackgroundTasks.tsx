/** Show still-active descendants when an ordinary conversation returns to idle. */
import { useCallback, useState } from 'react'
import type { JobView } from '@deepseek-ai/dsh-api-job-controller/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { Button, IconAgentsOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { NS } from './locales.ts'
import css from './BackgroundTasks.module.css'

type Target = { kind: 'child'; id: SessionId } | { kind: 'workflow'; id: JobView['id'] }

/** Scoped job roster and user-initiated stop for one owned target. */
export type BackgroundTasksInjected = {
  readonly hooks: { readonly jobs: HostObservable<readonly JobView[]> }
  /** Request cancellation, including pending work. False means the request failed. */
  readonly stop: (target: Target) => Promise<boolean>
}

/** Full props for the idle conversation's background work notice. */
export type BackgroundTasksProps = PropsRuntime<'conversation.input.dock'>
  & InjectFace<BackgroundTasksInjected> & PropsLocale<typeof NS>

function localTasks(list: SessionListState, statuses: SessionStatusSnapshot, root: SessionId): SessionId[] {
  const active: SessionId[] = []
  const visited = new Set([root])
  // Traverse only this root's held catalogs. In particular, a fork is not a subagent.
  for (const parent of visited) {
    for (const entry of list.projectionsBySession[parent]?.values.subagentCatalog ?? []) {
      const id = entry.id
      const child = list.projectionsBySession[id]
      if (entry.mode === 'external' || visited.has(id) || child?.state === 'migration-required'
        || list.byId[id]?.formatStatus === 'migration-required') continue
      visited.add(id)
      const running = statuses.get(id)?.running ?? list.byId[id]?.running
      const inbox = child?.values.inbox
      // A passive next-step notice is not work. A parked prompt or relay is.
      const queued = inbox !== undefined && (inbox['next-turn'].length > 0 || inbox['next-step'].some(item =>
        item !== null && typeof item === 'object' && 'source' in item
        && item.source !== null && typeof item.source === 'object' && 'kind' in item.source
        && (item.source.kind === 'user' || item.source.kind === 'agent-message')))
      if (running || queued) active.push(id)
    }
  }
  return active
}

function sameIds(a: readonly SessionId[], b: readonly SessionId[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i])
}

/**
 * Mount controls only for an open, idle main conversation. Key the in-flight
 * request to the Session so a late failure cannot affect another conversation.
 * @param props - composer owner state, list hooks, stop action and copy.
 * @returns the background work notice or null.
 */
export function BackgroundTasks(props: BackgroundTasksProps) {
  const { session } = props
  if (session.running || session.subagent !== null || session.removed || session.openState !== 'open') return null
  return <IdleTasks key={session.sessionId} {...props} />
}

function IdleTasks({ session, useSessions, useSessionStatus, useJobs, stop, t }: BackgroundTasksProps) {
  const root = session.sessionId
  const statuses = useSessionStatus(value => value)
  const children = useSessions(list => localTasks(list, statuses, root), sameIds)
  const jobs = useJobs(value => value)
  const targets: Target[] = []
  for (const job of jobs) {
    if (job.kind === 'workflow' && job.owner === root && job.status === 'running') {
      targets.push({ kind: 'workflow', id: job.id })
    }
  }
  for (const id of children) targets.push({ kind: 'child', id })
  if (targets.length === 0) return null
  return <StopBatch targets={targets} stop={stop} t={t} />
}

async function stopBatch(targets: Target[], stop: BackgroundTasksInjected['stop']): Promise<Target[]> {
  const failed: Target[] = []
  for (const kind of ['workflow', 'child'] as const) {
    const group = targets.filter(target => target.kind === kind)
    // If a scheduler is still running, interrupting a child can admit the next
    // queued call. Retry that scheduler before interrupting any remaining children.
    if (failed.length > 0) return [...failed, ...group]
    const results = await Promise.allSettled(group.map(async target => stop(target)))
    for (const [index, target] of group.entries()) {
      const result = results[index]
      if (result?.status !== 'fulfilled' || !result.value) failed.push(target)
    }
  }
  return failed
}

function StopBatch({ targets, stop, t }: Pick<BackgroundTasksProps, 'stop' | 't'> & { targets: Target[] }) {
  const [busy, setBusy] = useState(false)
  const [failures, setFailures] = useState<Target[]>([])
  const retry = targets.filter(target => failures.some(failed => failed.kind === target.kind && failed.id === target.id))
  const batch = retry.length > 0 ? retry : targets
  const requestStop = useCallback(() => {
    setBusy(true)
    void stopBatch(batch, stop).then((failed) => {
      setFailures(failed)
      setBusy(false)
    })
  }, [batch, stop])
  return (
    <div className={css.bar}>
      <IconAgentsOutlineRegular size={16} />
      <span role="status">{t(retry.length > 0 ? 'background.failed' : 'background.notice')}</span>
      <Button variant="outline" size="sm" disabled={busy} onClick={requestStop}>
        {t(busy ? 'background.stopping' : retry.length > 0 ? 'retry' : 'background.stop')}
      </Button>
    </div>
  )
}
