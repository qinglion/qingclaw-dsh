/** Read-only local labels for gateway rows. Never open Sessions to discover a title. */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'

/** Local display metadata only. No message previews, paths or Session handles. */
export interface UsageSession {
  readonly title?: string
  readonly workspace?: string
  readonly archived: boolean
  readonly openable: boolean
}

/** Exact gateway Session id to local catalog row, absent on a different device. */
export type UsageSessionLookup = (id: string) => UsageSession | undefined

interface Sources {
  sessions(): HostObservable<SessionListState> | undefined
  workspaces(): HostObservable<WorkspaceSnapshot> | undefined
  navigation(): Pick<UiWorkspace, 'openSession'> | undefined
  refresh(id: LocalId): Promise<void> | undefined
  defaultWorkspace(): string
  watch(listener: () => void): () => void
}

interface Catalog extends HostObservable<UsageSessionLookup> {
  readonly openSession: (id: string) => boolean
  prepare(ids: readonly string[], limit: number, signal: AbortSignal): void
}

type LocalId = SessionListState['ids'][number]

function lookupFor(
  sessions: SessionListState | undefined,
  workspaces: WorkspaceSnapshot | undefined,
  navigable: boolean,
  defaultName: string,
): UsageSessionLookup {
  if (sessions?.phase !== 'ready') return () => undefined
  // byId also retains transient Client rows. Only ids establishes Host membership.
  // Build the indexes once, on the first visible row of this snapshot.
  let ids: Map<string, LocalId> | undefined
  const groups = new Map<LocalId, string>()
  const archived = new Set(workspaces?.archivedSessionIds)
  const rows = new Map<LocalId, UsageSession>()
  return (id) => {
    if (!ids) {
      ids = new Map(sessions.ids.map(key => [key, key]))
      for (const group of workspaces?.items ?? []) {
        const name = workspaceDisplayTitle(group.title, defaultName).trim()
        if (!name || name === group.path) continue
        for (const key of group.sessionIds) if (!groups.has(key)) groups.set(key, name)
      }
    }
    const key = ids.get(id)
    if (!key) return
    const cached = rows.get(key)
    if (cached) return cached
    const session = sessions.byId[key]
    if (session?.id !== key || session.blank || session.origin === 'subagent' || session.origin === 'side') return
    // displayTitle can be a directory basename or the id itself.
    const title = session.title?.trim()
    const workspace = groups.get(key)
    const row = {
      ...(title && title !== key ? { title } : {}),
      ...(workspace ? { workspace } : {}),
      archived: archived.has(key),
      openable: navigable && workspaces?.phase === 'ready' && workspaces.state === 'idle' && !archived.has(key),
    }
    rows.set(key, row)
    return row
  }
}

/**
 * Keep the lookup stable until a catalog, workspace, or locale changes. The
 * optional services may appear after the account plugin or disappear on unload.
 * @param sources - Client catalog readers, navigation and service lifecycle.
 * @returns An observable for the settings slot and a click-time navigation guard.
 */
export function createUsageSessions(sources: Sources): Catalog {
  // Two background reads at most, including reads still running after a page change.
  const readers: [Promise<void>, Promise<void>] = [Promise.resolve(), Promise.resolve()]
  let previous: {
    sessions: SessionListState | undefined
    workspaces: WorkspaceSnapshot | undefined
    navigable: boolean
    defaultName: string
    lookup: UsageSessionLookup
  } | undefined
  function getSnapshot(): UsageSessionLookup {
    const sessions = sources.sessions()?.getSnapshot()
    const workspaces = sources.workspaces()?.getSnapshot()
    const navigable = sources.navigation() !== undefined
    const defaultName = sources.defaultWorkspace()
    if (!previous || previous.sessions !== sessions || previous.workspaces !== workspaces
      || previous.navigable !== navigable || previous.defaultName !== defaultName) {
      previous = { sessions, workspaces, navigable, defaultName, lookup: lookupFor(sessions, workspaces, navigable, defaultName) }
    }
    return previous.lookup
  }
  return {
    getSnapshot,
    prepare(ids, limit, signal) {
      const requested = new Set(ids)
      let count = 0
      for (const key of sources.sessions()?.getSnapshot().ids ?? []) {
        if (signal.aborted || count >= limit) break
        if (!requested.delete(key)) continue
        const row = getSnapshot()(key)
        if (!row?.openable || row.title) continue
        const slot = count % 2 === 0 ? 0 : 1
        count++
        readers[slot] = readers[slot].then(async () => {
          if (signal.aborted) return
          const current = getSnapshot()(key)
          const list = sources.sessions()?.getSnapshot()
          if (!current?.openable || current.title || list?.byId[key]?.formatStatus === 'migration-required') return
          // A projected null means genuinely untitled. Never retry on list updates:
          // refreshProjections publishes the result through the same Session list.
          const projection = list?.projectionsBySession[key]
          if (projection && (projection.state !== 'idle' || projection.values.title !== undefined)) return
          await sources.refresh(key)
        }).catch(() => { /* Local titles are optional and cannot invalidate gateway amounts. */ })
      }
    },
    subscribe(listener) {
      let sessions = sources.sessions()?.subscribe(listener)
      let workspaces = sources.workspaces()?.subscribe(listener)
      const stop = sources.watch(() => {
        sessions?.()
        workspaces?.()
        sessions = sources.sessions()?.subscribe(listener)
        workspaces = sources.workspaces()?.subscribe(listener)
        listener()
      })
      return () => { stop(); sessions?.(); workspaces?.() }
    },
    openSession(id) {
      const navigation = sources.navigation()
      if (!navigation || !getSnapshot()(id)?.openable) return false
      // Pass a current Host id to reveal, never a gateway string to create.
      const key = sources.sessions()?.getSnapshot().ids.find(value => value === id)
      if (!key) return false
      try {
        navigation.openSession(key)
        return true
      } catch {
        return false
      }
    },
  }
}
