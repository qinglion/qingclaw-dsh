/** Shared transport rules for model credentials issued by the account site. */
import type { DeepSeekAccount, PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { attributionHeaders, LlmError } from '@deepseek-ai/dsh-llm'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { waitForRequest } from './network-recovery.ts'

/**
 * A failed login check must not retry a turn or release an unverified credential.
 * @param account - device login owner.
 * @param signal - cache lifetime or an already bounded exchange attempt.
 * @param until - absolute exchange deadline when the caller has no attempt timer.
 * @returns the current login, or null when signed out.
 */
export async function credentialSession(
  account: Pick<DeepSeekAccount, 'getPlatformSession'>, signal: AbortSignal, until?: number,
): Promise<PlatformSession | null> {
  signal.throwIfAborted()
  const remaining = until === undefined ? 0 : Math.max(1, until - Date.now())
  using limit = deadline(signal, remaining, 'QINGCLAW_LOGIN_CHECK_TIMEOUT')
  try {
    const session = await waitForRequest(account.getPlatformSession(), limit.signal)
    limit.signal.throwIfAborted()
    if (until === undefined || Date.now() < until) return session
  } catch {
    signal.throwIfAborted()
  }
  throw new LlmError('无法确认青狮登录状态，已停止本次请求。', 'ABORTED')
}

/**
 * Bind an order to the exact login that initiated it.
 *
 * @param session - Website login captured by a paid account operation.
 * @returns In-memory binding for identity comparisons. Never log, persist or transmit this value.
 */
export function sessionKey(session: PlatformSession): string {
  return `${session.origin}\n${session.token}`
}

/**
 * Open a model credential exchange with one session binding and one deadline.
 * @param account - Owner of the platform login.
 * @param signal - Lifetime of the requesting cache.
 * @param budgetMs - Maximum time for lookup and exchange together.
 * @returns The initial login, its binding and the remaining exchange deadline, or nothing after sign-out.
 */
export async function beginCredentialRead(
  account: Pick<DeepSeekAccount, 'getPlatformSession'>, signal: AbortSignal, budgetMs: number,
): Promise<{ session: PlatformSession; key: string; until: number } | undefined> {
  const until = Date.now() + budgetMs
  const session = await credentialSession(account, signal, until)
  signal.throwIfAborted()
  if (session) return { session, key: sessionKey(session), until }
}

/**
 * Build the authenticated request for either model credential endpoint.
 * @param session - login captured by this exchange.
 * @param signal - current attempt's cancellation signal.
 * @returns a JSON request that cannot redirect the device credential.
 */
export function credentialPost(session: PlatformSession, signal: AbortSignal): RequestInit {
  signal.throwIfAborted()
  const headers = new Headers(attributionHeaders())
  for (const [name, value] of Object.entries(session.requestHeaders ?? {})) headers.set(name, value)
  headers.set('accept', 'application/json')
  headers.set('content-type', 'application/json')
  headers.set('x-dsh-auth-token', session.token)
  return { method: 'POST', headers, body: '{}', redirect: 'error', signal }
}

/**
 * Map interrupted credential responses without hiding protocol failures or cancellation.
 * @param endpoint - account endpoint whose body could not be read.
 * @param signal - an abort takes precedence over a simultaneous stream error.
 * @param error - body read or protocol failure.
 * @returns the original protocol error or a retryable transport failure.
 */
export function credentialResponseError(endpoint: 'model-key' | 'model-token', signal: AbortSignal, error: unknown): LlmError {
  signal.throwIfAborted()
  if (error instanceof LlmError) return error
  return new LlmError(`QingClaw ${endpoint} response was interrupted.`, 'TRANSPORT', { cause: error })
}
