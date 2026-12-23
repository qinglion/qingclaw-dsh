/** Send one deliberate request to the local Host. A missing receipt never triggers a retry. */
import type { SessionIdOf } from '@deepseek-ai/dsh-client-ui-slots/client'

type ShellTransport = { __DSH_TRANSPORT__?: { fetch?: typeof fetch } }
type Outcome = 'accepted' | 'waiting' | 'empty' | 'stale' | 'unavailable'

/**
 * Ask the local Host to resume one paused turn after user confirmation.
 * @param sessionId - session containing the paused work.
 * @param turn - exact closed turn the user chose to continue.
 * @param signal - cancels the wait when the user leaves or changes account.
 * @returns The Host decision. An unavailable decision leaves admission unconfirmed.
 */
export async function continueWork(sessionId: SessionIdOf, turn: number, signal: AbortSignal): Promise<Outcome> {
  const url = new URL('api/qingclaw/continue', document.baseURI)
  const send = (globalThis as ShellTransport).__DSH_TRANSPORT__?.fetch ?? globalThis.fetch
  const response = await send(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, cache: 'no-store', redirect: 'error',
    body: JSON.stringify({ sessionId, turn }), signal,
  })
  if (!response.ok) return 'unavailable'
  const reply: unknown = await response.json()
  if (!reply || typeof reply !== 'object' || !('status' in reply)) return 'unavailable'
  const { status } = reply
  if (status === 'accepted' || status === 'waiting' || status === 'empty' || status === 'stale') return status
  return 'unavailable'
}
