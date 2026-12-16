/** Session classification for QingClaw conversation policies. */
import type { Session } from '@deepseek-ai/dsh-session'

/**
 * A rewind replaces its source in the sidebar and retains primary conversation behavior.
 * @param session - active conversation receiving the user's messages.
 * @returns whether QingClaw should apply primary conversation policies.
 */
export function isPrimaryConversation(session: Session): boolean {
  const { origin } = session.header
  return origin === undefined || origin === 'rewind'
}
