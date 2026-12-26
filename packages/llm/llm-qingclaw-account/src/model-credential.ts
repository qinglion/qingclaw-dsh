/** Shared transport rules for model credentials issued by the account site. */
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { attributionHeaders, LlmError } from '@deepseek-ai/dsh-llm'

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
