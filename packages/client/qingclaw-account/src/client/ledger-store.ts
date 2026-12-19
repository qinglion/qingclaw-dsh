/** A visible turn and its title share one ephemeral settlement read. */
import type { AccountLedger, LedgerSessionId } from '@deepseek-ai/dsh-deepseek-account/types'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'

/** Only observed turns have entries. Absence means loading, null means unavailable. */
export type LedgerRows = ReadonlyMap<string, AccountLedger | null>

/** Read subscriptions are grouped by account lifetime and by conversation turn. */
export interface LedgerStore extends HostObservable<LedgerRows> {
  /** @param session - active account conversation. @param turn - one-based turn. @returns release for this consumer. */
  readonly watch: (session: LedgerSessionId, turn: number) => () => void
  /** @param session - active account conversation. @param turn - one-based turn. */
  readonly refresh: (session: LedgerSessionId, turn: number) => void
  /** Discard both visible and in-flight data on a grant change or disposal. */
  readonly clear: () => void
}

/**
 * Identify the usage snapshot shared by views of one turn.
 *
 * @param session - Conversation identifier.
 * @param turn - One-based turn number.
 * @returns The snapshot key.
 */
export function ledgerKey(session: LedgerSessionId, turn: number): string {
  return `${session}/${turn}`
}

// The last gateway settlement may arrive after the reply is already visible.
// Limit follow-up reads to the lifetime of the shared, mounted receipt.
const SETTLEMENT_DELAYS_MS = [2_000, 5_000, 15_000] as const

interface Reader {
  users: number
  busy: boolean
  checks: number
  timer: ReturnType<typeof setTimeout> | undefined
}

function cancelCheck(reader: Reader): void {
  if (reader.timer !== undefined) clearTimeout(reader.timer)
  reader.timer = undefined
}

/**
 * Share an account read between the title and final reply. Only visible receipts
 * live in memory; an old grant's in-flight answer cannot publish into a new reader.
 * @param read - current account's settlement query.
 * @returns observation source with per-turn read commands.
 */
export function createLedgerStore(read: (session: LedgerSessionId, turn: number) => Promise<AccountLedger | null>): LedgerStore {
  let rows: LedgerRows = new Map()
  const readers = new Map<string, Reader>()
  const listeners = new Set<() => void>()
  function publish(next: LedgerRows): void {
    rows = next
    for (const listener of listeners) listener()
  }
  function refresh(session: LedgerSessionId, turn: number): void {
    const key = ledgerKey(session, turn)
    const reader = readers.get(key)
    if (!reader || reader.busy) return
    cancelCheck(reader)
    reader.busy = true
    const finish = (data: AccountLedger | null): void => {
      if (readers.get(key) !== reader) return
      reader.busy = false
      const delay = SETTLEMENT_DELAYS_MS[reader.checks]
      if (data && data.pendingCount > 0 && delay !== undefined) {
        reader.timer = setTimeout(() => {
          if (readers.get(key) !== reader) return
          reader.checks++
          refresh(session, turn)
        }, delay)
      }
      publish(new Map(rows).set(key, data))
    }
    void read(session, turn).then(finish, () => { finish(null) })
  }
  return {
    getSnapshot: () => rows,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    watch(session, turn) {
      const key = ledgerKey(session, turn)
      const reader = readers.get(key) ?? { users: 0, busy: false, checks: 0, timer: undefined }
      if (reader.users++ === 0) {
        readers.set(key, reader)
        // A render cancelled before commit must never send an account request.
        queueMicrotask(() => { if (readers.get(key) === reader) refresh(session, turn) })
      }
      return () => {
        if (readers.get(key) !== reader || --reader.users > 0) return
        cancelCheck(reader)
        readers.delete(key)
        const next = new Map(rows)
        if (next.delete(key)) publish(next)
      }
    },
    refresh,
    clear() {
      for (const reader of readers.values()) cancelCheck(reader)
      readers.clear()
      publish(new Map())
    },
  }
}
