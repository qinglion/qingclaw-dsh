/** Bounded recovery for credential lookups and explicitly idempotent uploads only. */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { deadline } from '@deepseek-ai/dsh-timeout'

/**
 * Stop a single caller waiting without cancelling a shared credential refresh.
 * @param work - Operation shared by one or more callers.
 * @param signal - Optional cancellation signal for this caller.
 * @returns The operation result, rejecting with the abort reason if cancellation wins.
 */
export async function waitForRequest<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  const cancelled = Promise.withResolvers<never>()
  const abort = () => { cancelled.reject(signal.reason) }
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    return await Promise.race([work, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function retryable(error: unknown, credential: boolean): boolean {
  if (!(error instanceof LlmError)) return false
  const status = error.failure.status
  // A paid tool that returned an HTTP error may already have run at the provider.
  if (status !== undefined) return credential && [408, 500, 502, 503, 504].includes(status)
  return error.code === 'TRANSPORT' || error.code === 'TIMEOUT'
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  const wait = Promise.withResolvers<void>()
  const timer = setTimeout(wait.resolve, ms)
  try {
    await waitForRequest(wait.promise, signal)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Keep retries inside one deadline. OS sleep can suspend monotonic timers, so also
 * check wall time after waking and abandon the pre-sleep socket before resending.
 * @param kind - uploads must reuse a single server-enforced idempotency key.
 * @param timeoutMs - total budget including backoff and response bodies.
 * @param upstream - cache lifetime or the tool execution signal.
 * @param send - one cancellable attempt, including reading its response.
 * @returns the first complete result.
 */
export async function recoverRequest<T>(
  kind: 'credential' | 'upload' | 'pdf', timeoutMs: number, upstream: AbortSignal | undefined,
  send: (signal: AbortSignal, attempt: number) => Promise<T>,
): Promise<T> {
  const credential = kind === 'credential'
  const waits = credential ? [1_000, 6_000] : [1_000, 5_000, 12_000]
  const end = Date.now() + timeoutMs
  const owner = new AbortController()
  const signal = upstream ? AbortSignal.any([upstream, owner.signal]) : owner.signal
  const timeout = () => new LlmError(`QingClaw ${kind} timed out after ${timeoutMs} ms.`, 'TIMEOUT')
  let lastTick = Date.now()
  let active: AbortController | undefined
  const checkClock = () => {
    const now = Date.now()
    if (now >= end) owner.abort(timeout())
    else if (now - lastTick > 10_000) active?.abort(new LlmError('Connection interrupted during sleep.', 'TRANSPORT'))
    lastTick = now
  }
  const heartbeat = setInterval(checkClock, 1_000)
  try {
    for (let attempt = 0; ; attempt++) {
      checkClock()
      signal.throwIfAborted()
      const remaining = Math.max(1, end - Date.now())
      const delay = waits[attempt]
      // Keep time for another connection when the first credential endpoint stalls.
      const cap = credential && delay !== undefined && remaining > delay + 1_000 ? Math.floor(timeoutMs / 4) : remaining
      active = new AbortController()
      using limit = deadline(AbortSignal.any([signal, active.signal]), Math.min(cap, remaining), 'QINGCLAW_REQUEST')
      try {
        const value = await waitForRequest(send(limit.signal, attempt), limit.signal)
        // A complete PDF reply can confirm or block an order. Keep it if it won the race with cancellation.
        if (kind !== 'pdf' && Date.now() >= end) throw timeout()
        return value
      } catch (cause) {
        signal.throwIfAborted()
        const failure = limit.signal.aborted ? timeout() : cause
        const error: unknown = active.signal.aborted ? active.signal.reason : failure
        if (delay === undefined || !retryable(error, credential) || Date.now() + delay >= end) throw error
        active = undefined
        await pause(delay, signal)
      }
    }
  } finally {
    clearInterval(heartbeat)
  }
}
