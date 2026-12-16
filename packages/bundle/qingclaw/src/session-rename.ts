/** Rename the live conversation through the same title service as the sidebar. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionTitleInvalidError } from '@deepseek-ai/dsh-session-title'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { isPrimaryConversation } from './primary-conversation.ts'

const NAME = 'rename_current_session'

/**
 * Offer a single title field in ordinary conversations. A later manual rename
 * takes precedence over a model response still in flight.
 * @param ctx - QingClaw distribution context.
 */
export function installSessionRename(ctx: Context): void {
  ctx.inject(['sessionTitle'], (scope) => {
    const registry = new AgentToolRegistry()
    const userTurns = new WeakSet<Session>()
    scope.on('session/event', (session, event) => {
      if (event.type === 'user/message' && event.data.source.kind === 'user') userTurns.add(session)
      if (event.type === 'turn/end' || (event.type === 'session/title' && event.data.source.kind === 'user')) {
        userTurns.delete(session)
      }
    })
    scope.effect(() => registry.register(defineTool({
      name: NAME,
      description: 'Rename this conversation only when the user requests it or their naming rules require it. Use this tool once. If unavailable, leave the title unchanged and continue the main task without operating the interface or shell.',
      parameters: {
        title: { type: 'string', required: true, description: 'New conversation title on one line.' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, title: string) => [{ type: 'text', text: title }],
      },
      execute({ title }, exec) {
        exec.signal.throwIfAborted()
        const agent = exec.agent
        if (!agent || !exec.toolStep || !isPrimaryConversation(agent.session) || scope.agents.get(agent.id) !== agent
          || scope.agents.currentInitiator() !== agent || !userTurns.has(agent.session)) {
          throw new ToolContextUnavailableError('Leave the title unchanged and continue the main task.')
        }
        try {
          return Promise.resolve(scope.sessionTitle.rename(agent.session, title).title)
        } catch (error) {
          if (error instanceof SessionTitleInvalidError) throw new ToolArgsError(['Enter a visible title.'])
          throw error
        }
      },
    })), 'qingclaw.session-rename')
    scope.tools.include(registry)
    const offer = (agent: Agent) => {
      if (isPrimaryConversation(agent.session)) registry.set(agent, [NAME])
    }
    scope.on('agent/created', ({ agent }) => { offer(agent) })
    for (const agent of scope.agents.list()) offer(agent)
  })
}
