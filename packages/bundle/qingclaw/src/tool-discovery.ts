/** Help the model recheck this session's tools after stale or foreign tool references. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { currentOfficeName } from './office-tool-compat.ts'
import { isPrimaryConversation } from './primary-conversation.ts'

const guidance = '工具名、参数和调用方式以本步声明为准。历史对话、记忆、角色和外部技能中的工具名可能已过时。'
  + '先查当前技能目录，不要把模型工具当作终端命令查找或运行。处理文档转换、页面渲染、表格重算或 Word 排版时，如目录列有 office 且尚未加载，先用 skill 加载 office，再核对下一步的工具声明。'

type Hint = 'missing' | string[]

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function output(stream: unknown): string {
  return record(stream) && typeof stream.text === 'string' ? stream.text.slice(0, 8192) : ''
}

function missingName(name: string): Hint {
  const target = currentOfficeName(name)
  return target === undefined ? 'missing' : [target]
}

// A later command can mask a failed lookup, e.g. which office_convert office_render 2>&1; ls ...
// Keep real command paths, aliases and successful standalone lookups out of recovery.
function lookupHint(operands: string, stdout: string): Hint | undefined {
  const found = new Set<string>()
  for (const line of stdout.split(/\r?\n/)) {
    // A bare token inside a diagnostic such as "office_render not found" is not a match.
    const entry = /^(?:Alias|Function|Application|Cmdlet|ExternalScript)\s+(\S+)/i.exec(line.trim())?.[1]
      ?? /^(\S+) is (?:aliased|a function|a shell builtin)/.exec(line)?.[1]
      ?? line.trim().replace(/^.*[\\/]/, '')
    found.add(entry.replace(/\.exe$/i, ''))
  }
  const targets = new Set<string>()
  for (const operand of operands.split(/[\s,]+/)) {
    const name = operand.replace(/^['"]|['"]$/g, '')
    const current = currentOfficeName(name)
    if (current && !found.has(name)) targets.add(current)
  }
  if (targets.size) return [...targets]
}

// Inspect only the first simple command. Never replay arguments or diagnostic text.
function shellHint(shell: 'bash' | 'pwsh', args: unknown, value: unknown): Hint | undefined {
  if (!record(args) || typeof args.command !== 'string' || !record(value) || value.kind !== 'foreground'
    || typeof value.exitCode !== 'number' || value.aborted || value.timedOut || value.stopped !== undefined
    || (record(value.sandbox) && value.sandbox.denied)) return
  const command = args.command.slice(0, 4096).trimStart().replace(/^&\s+/, '')
  const first = command.split(/[;&|<>\r\n]/, 1)[0]?.trim()
  if (!first) return
  const probe = shell === 'pwsh'
    ? /^(?:where\.exe|Get-Command|gcm|which)\s+(.+)$/i.exec(first)
    : /^(?:which|where(?:\.exe)?|command\s+-v|type)\s+(.+)$/.exec(first)
  if (probe?.[1]) {
    if (value.exitCode === 0 && !/[;|\n]|&&/.test(command)) return
    return lookupHint(probe[1], output(value.stdout))
  }
  if (value.exitCode === 0) return
  const executable = /^['"]?([\w.-]+)['"]?(?:\s|$)/.exec(first)?.[1]
  if (!executable) return
  const errors = output(value.stderr) + '\n' + output(value.stdout)
  if ((value.exitCode === 127 && errors.includes(executable + ': command not found'))
    || errors.includes("The term '" + executable + "' is not recognized")
    || (errors.includes('CommandNotFoundException') && errors.includes(executable))) return missingName(executable)
}

function recovery(ctx: Context, agent: Agent, hint: Hint): string {
  const canLoad = ctx.tools.getRegistration('skill', agent) !== undefined
  let next = canLoad ? '查当前技能目录，按需加载匹配的技能，再核对工具声明。' : '重新核对本步工具声明。'
  if (hint !== 'missing') {
    const targets = hint.filter(name => ctx.tools.get(name, agent))
    if (targets.length) next = '按本步声明使用已开放的 ' + targets.join('、') + '。'
    else if (canLoad) next = '若当前目录列有 office 且尚未加载，先用 skill 加载 office，再检查下一步声明。'
    next = 'Office 工具通过模型工具接口调用，终端查找结果不能判定它们是否可用。' + next
  }
  return next + '不要仅凭名称查找失败就安装软件、绕过限制或重复已执行的操作。'
}

/**
 * Supply persona-independent guidance and at most one reminder of each kind per turn.
 * @param ctx - QingClaw scope owning both the runtime context and result observers.
 */
export function installToolDiscovery(ctx: Context): void {
  ctx.inject(['systemPrompt'], (scope) => {
    scope.systemPrompt.context({
      name: 'qingclaw:tool-discovery',
      order: scope.systemPrompt.getContextOrder('PLUGIN_CLIS'),
      required: true,
      text: ({ agent }) => agent && isPrimaryConversation(agent.session)
        && ctx.tools.getRegistration('skill', agent) ? guidance : '',
    })
  })
  const turns = new WeakMap<Session, { pending?: Hint; sent?: 'missing' | 'office' }>()
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') turns.delete(session)
  })
  ctx.on('tools/result', (exec, result) => {
    if (!exec.agent || !exec.toolStep || exec.parent || exec.signal.aborted || !isPrimaryConversation(exec.agent.session)) return
    let hint: Hint | undefined
    if (result.error?.info?.code === 'UNKNOWN_TOOL') hint = missingName(exec.name)
    else if (!result.isError && (exec.name === 'bash' || exec.name === 'pwsh')) hint = shellHint(exec.name, exec.arguments, result.value)
    if (!hint) return
    const { session } = exec.agent
    const turn = turns.get(session) ?? {}
    if (turn.sent === 'office' || (hint === 'missing' && (turn.pending || turn.sent))) return
    turn.pending = Array.isArray(turn.pending) && Array.isArray(hint) ? [...new Set([...turn.pending, ...hint])] : hint
    turns.set(session, turn)
  })
  ctx.on('agent/pre-step', async ({ agent, signal, step }, next): Promise<PreStepDecision> => {
    const decision = await next()
    const turn = turns.get(agent.session)
    if (!turn?.pending) return decision
    const hint = turn.pending
    delete turn.pending
    if (step === 1 || decision.kind === 'reject' || signal.aborted || decision.concludeAfterTools
      || decision.messages.some(message => message.source.kind === 'user')) return decision
    turn.sent = hint === 'missing' ? 'missing' : 'office'
    const message = createUserMessage({
      source: { kind: 'qingclaw-tool-discovery', form: 'instructions' },
      content: [{ type: 'text', text: recovery(ctx, agent, hint) }],
    })
    return { ...decision, messages: [...decision.messages, message] }
  })
}
