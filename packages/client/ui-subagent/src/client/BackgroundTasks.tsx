/** Expose background work both during a turn and after it finishes. */
import { useCallback, useState } from 'react'
import type { JobView } from '@deepseek-ai/dsh-api-job-controller/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { Button, IconAgentsOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { NS } from './locales.ts'
import css from './BackgroundTasks.module.css'

type Target =
  | { kind: 'turn'; id: SessionId; turn: number | undefined }
  | { kind: 'workflow'; id: JobView['id'] }
  | { kind: 'child'; id: SessionId }

/** Scoped job roster and user-initiated stop for one owned target. */
export type BackgroundTasksInjected = {
  readonly hooks: {
    readonly jobs: HostObservable<readonly JobView[]>
    readonly openTurn: HostObservable<number | undefined>
  }
  /** Cancel the current turn or a background target. Only child queues are cleared. */
  readonly stop: (target: Target) => Promise<boolean>
}

/** Full props for the conversation's background work notice. */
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
 * Mount controls only for an open main conversation. Key the in-flight
 * request to the Session so a late failure cannot affect another conversation.
 * @param props - composer owner state, list hooks, stop action and copy.
 * @returns the background work notice or null.
 */
export function BackgroundTasks(props: BackgroundTasksProps) {
  const { session } = props
  if (session.subagent !== null || session.removed || session.openState !== 'open') return null
  return <SessionTasks key={session.sessionId} {...props} />
}

function SessionTasks({ session, useSessions, useSessionStatus, useJobs, useOpenTurn, stop, t }: BackgroundTasksProps) {
  const root = session.sessionId
  const turn = useOpenTurn(value => value)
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
  // Workflows can own some of the visible children. Only count a plain child roster.
  let notice: string
  if (!session.running) notice = t('background.notice')
  else if (children.length === targets.length) notice = t('background.children', { count: String(children.length) })
  else notice = t('background.workflows')
  if (session.running) targets.unshift({ kind: 'turn', id: root, turn })
  return <StopBatch targets={targets} notice={notice} stop={stop} t={t} />
}

async function stopBatch(targets: Target[], stop: BackgroundTasksInjected['stop']): Promise<Target[]> {
  const failed: Target[] = []
  for (const kind of ['turn', 'workflow', 'child'] as const) {
    const group = targets.filter(target => target.kind === kind)
    if (group.length === 0) continue
    // Stop producers before children, otherwise a freed slot can start another
    // queued call. Carry deferred targets into Retry without repeating successes.
    if (failed.length > 0) {
      failed.push(...group)
      continue
    }
    const results = await Promise.allSettled(group.map(async target => stop(target)))
    for (const [index, target] of group.entries()) {
      const result = results[index]
      if (result?.status !== 'fulfilled' || !result.value) failed.push(target)
    }
  }
  return failed
}

function sameTarget(left: Target, right: Target): boolean {
  return left.kind === right.kind && left.id === right.id
    && (left.kind !== 'turn' || (right.kind === 'turn' && left.turn === right.turn))
}

function StopBatch({ targets, notice, stop, t }: Pick<BackgroundTasksProps, 'stop' | 't'> & {
  targets: Target[]
  notice: string
}) {
  const [busy, setBusy] = useState(false)
  const [failures, setFailures] = useState<Target[]>([])
  const retry = targets.filter(target => failures.some(failed => sameTarget(target, failed)))
  const batch = retry.length > 0 ? retry : targets
  const action = batch[0]?.kind === 'turn' ? 'background.stopTurn' : 'background.stop'
  const label = retry.length > 0 ? t('retry') : t(action)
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
      <span role="status">{retry.length > 0 ? t('background.failed') : notice}</span>
      <Button variant="outline" size="sm" disabled={busy} onClick={requestStop}>
        {busy ? t('background.stopping') : label}
      </Button>
    </div>
  )
}
