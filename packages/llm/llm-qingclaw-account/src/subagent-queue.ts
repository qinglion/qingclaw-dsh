/** Concurrent QingClaw subagent streams share a FIFO per signed-in session. */
import { LlmError } from '@deepseek-ai/dsh-llm'

interface SessionQueue {
  active: number
  waiting: Set<PromiseWithResolvers<void>>
}

function cancelled(): LlmError {
  return new LlmError('QingClaw subagent request cancelled before dispatch.', 'ABORTED')
}

/** Owns only the queued requests. The caller keeps its permit until the model stream closes. */
export class SubagentQueue {
  private readonly limit: number
  private readonly sessions = new Map<string, SessionQueue>()

  /** @param limit - maximum concurrent streams for each independent login. */
  constructor(limit: number) {
    this.limit = limit
  }

  /**
   * Reserve one stream. A released permit passes directly to the oldest remaining waiter.
   * @param sessionKey - opaque login identity held only while this account has active requests.
   * @param signal - cancellation of this request, including time spent waiting.
   * @returns a permit to dispose on every stream exit, indicating whether dispatch was deferred.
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
