/** Account facts the credit surfaces read, refreshed from the account service. */
import type { Context } from '@deepseek-ai/cordis'
import type { AccountProfile } from '@deepseek-ai/dsh-deepseek-account/types'
import type { HostObservable, SessionIdOf } from '@deepseek-ai/dsh-client-ui-slots/client'

type PauseVisibility = HostObservable<ReadonlyMap<SessionIdOf, number>> & {
  showPause: (session: SessionIdOf) => () => void
}

/**
 * Track mounted recovery cards to avoid a second credit notice in the same session.
 * @returns Per-session card counts and a registration function that returns its own cleanup.
 */
export function createPauseVisibility(): PauseVisibility {
  const listeners = new Set<() => void>()
  let counts = new Map<SessionIdOf, number>()
  function update(session: SessionIdOf, change: number) {
    const next = (counts.get(session) ?? 0) + change
    counts = new Map(counts)
    if (next > 0) counts.set(session, next)
    else counts.delete(session)
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: (): ReadonlyMap<SessionIdOf, number> => counts,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    showPause: (session: SessionIdOf) => {
      update(session, 1)
      return () => { update(session, -1) }
    },
  }
}

/** One read of the account facts a credit surface needs. */
export interface QuotaState {
  /** Local grant generation. Credential or connection changes invalidate account-bound controls. */
  readonly generation: number
  /** Whether an account grant is stored. */
  readonly signedIn: boolean
  /** Ready profile, absent while signed out or before the first read settles. */
  readonly profile: AccountProfile | undefined
  /** Platform page that tops up the account, empty when the account publishes none. */
  readonly topUpUrl: string
  /** Platform page that lists usage, empty when the account publishes none. */
  readonly usageUrl: string
}

/** Snapshot source shared by every credit surface of this plugin. */
export interface QuotaStore {
  /** @returns the current facts. */
  readonly getSnapshot: () => QuotaState
  /** @param listener - called after every published change. @returns the unsubscribe callback. */
  readonly subscribe: (listener: () => void) => () => void
  /** Share an active read, retrying once if the Host invalidates it during a refresh. @returns fulfillment after the read settles. */
  readonly refresh: () => Promise<void>
  /** Drop cached facts and ignore any previous profile read. */
  readonly reset: () => void
}

const EMPTY: QuotaState = { generation: 0, signedIn: false, profile: undefined, topUpUrl: '', usageUrl: '' }

/**
 * Track the signed-in account's credits from the account service.
 * @param ctx - client plugin context owning the account service and its stream.
 * @returns the shared quota snapshot source.
 */
export function createQuotaStore(ctx: Context): QuotaStore {
  let state: QuotaState = EMPTY
  let generation = 0
  let refreshSequence = 0
  let reading: Promise<void> | undefined
  const listeners = new Set<() => void>()
  const publish = (next: QuotaState): void => {
    state = next
    for (const listener of listeners) listener()
  }
  const read = async (): Promise<void> => {
    const requested = generation
    const snapshot = ctx.accountUi.getSnapshot()
    if (snapshot.failed || snapshot.view?.status !== 'credential-stored') {
      publish({ ...EMPTY, generation })
      return
    }
    // A grant is enough to recheck credits even if the first profile request fails.
    const { topUpUrl, usageUrl } = snapshot.view.links
    if (!state.signedIn) publish({ generation, signedIn: true, profile: undefined, topUpUrl, usageUrl })
    const sequence = refreshSequence
    const metadata = ctx.accountUi.clientMetadata(ctx.locale.getSnapshot().active)
    let result = await ctx.remote.account.getProfile(metadata)
    // A usage change can invalidate the in-flight profile on the Host. Honor a
    // refresh that joined that read without polling on a missing profile.
    if (generation === requested && sequence !== refreshSequence && result.ok && result.value === null) {
      result = await ctx.remote.account.getProfile(metadata)
    }
    if (generation !== requested || !result.ok || !result.value) return
    const details = result.value
    publish({
      generation,
      signedIn: true,
      profile: details.status === 'ready' ? details.value : undefined,
      topUpUrl, usageUrl,
    })
  }
  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    reset: () => {
      reading = undefined
      publish({ ...EMPTY, generation: ++generation })
    },
    refresh: () => {
      refreshSequence++
      const requested = generation
      reading ??= read().catch((_readFailed: unknown) => {
        // A failed read keeps the previous facts; the next account frame retries.
      }).finally(() => { if (requested === generation) reading = undefined })
      return reading
    },
  }
}
