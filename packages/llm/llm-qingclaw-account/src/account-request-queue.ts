/** Bound parallel QingClaw requests with a separate FIFO per group. */
import { LlmError } from '@deepseek-ai/dsh-llm'

interface SessionQueue {
  active: number
  waiting: Set<PromiseWithResolvers<void>>
}

function cancelled(): LlmError {
  return new LlmError('QingClaw request cancelled before dispatch.', 'ABORTED')
}

/** Owns only the queued requests. The caller keeps its permit until the request and any downloads finish. */
export class AccountRequestQueue {
  private readonly limit: number
  private readonly sessions = new Map<string, SessionQueue>()

  /** @param limit - maximum concurrent operations per group. */
  constructor(limit: number) {
    this.limit = limit
  }

  /**
   * Reserve one slot. A released permit passes directly to the oldest remaining waiter.
   * @param sessionKey - group identifier retained only while this group is active.
   * @param signal - cancellation of this request, including time spent waiting.
   * @returns a permit to dispose on every exit, indicating whether dispatch was deferred.
   */
  async acquire(sessionKey: string, signal?: AbortSignal): Promise<Disposable & { waited: boolean }> {
    if (signal?.aborted) throw cancelled()
    let session = this.sessions.get(sessionKey)
    if (!session) {
      session = { active: 0, waiting: new Set() }
      this.sessions.set(sessionKey, session)
    }
    const { waiting } = session
    const waited = session.active >= this.limit
    if (waited) {
      const entry = Promise.withResolvers<void>()
      waiting.add(entry)
      const abort = () => {
        if (waiting.delete(entry)) entry.reject(cancelled())
      }
      signal?.addEventListener('abort', abort, { once: true })
      try {
        await entry.promise
      } finally {
        signal?.removeEventListener('abort', abort)
      }
    } else {
      session.active++
    }

    return {
      waited,
      [Symbol.dispose]: () => {
        const next = waiting.values().next().value
        if (next) {
          waiting.delete(next)
          next.resolve()
        } else if (--session.active === 0) {
          this.sessions.delete(sessionKey)
        }
      },
    }
  }

  /** Retire waiting work on sign-out and plugin disposal. Running calls own their own signals. */
  cancelPending(): void {
    for (const { waiting } of this.sessions.values()) {
      for (const entry of waiting) entry.reject(cancelled())
      waiting.clear()
    }
  }
}
