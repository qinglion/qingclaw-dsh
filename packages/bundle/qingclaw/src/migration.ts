/** Keep raw 1.0 automation separate from the user's conversation import. */
import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type {} from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { isPrimaryConversation } from './primary-conversation.ts'

const handoff = '本次涉及青狮升级或对话迁移。先分清旧对话、工作文件和自动化。'
  + '导入 1.0 对话时，引导用户在“青狮插件”查看“青狮龙虾 1.0 对话迁移”，已安装时在通用设置按标题或日期勾选。'
  + '不要代购、自动安装、直接改写会话库、索引或缓存，也不要把旧技能和密钥整包搬入。'
  + '保留原工作区。只按需查找指定资料，不要把全部历史塞入请求。完成后给出可复制的简短交接摘要，列出进度、成果路径、约束和待核实项，建议在目标工作区新建会话接续。'
  + '旧脚本先核对路径、依赖、授权和返回格式，优先使用当前可用的生图和公众号工具。未核实回执前不要重新生成或推送。'

function migrationRequest(text: string): boolean {
  if (!/(迁移|转移|导入|搬到|搬过来|升级|\b(?:migrate|migration|import|upgrade|move)\b)/iu.test(text)) return false
  return /openclacky|\.clacky\b|青狮(?:龙虾)?\s*(?:旧版|1\.0)/iu.test(text)
    || /(?:旧(?:版|的)?|原来(?:的)?|1\.0).{0,32}(?:会话|对话|工作记录|聊天记录|工作区|技能|sessions?|chats?|workspaces?)/iu.test(text)
    || /(?:会话|对话|聊天记录|sessions?|chats?).{0,20}(?:1\.0|青狮|旧版)/iu.test(text)
    || /(?:会话|对话).{0,20}工作区|工作区.{0,20}(?:会话|对话)/u.test(text)
}

const internal = /(?:^|[\s/"'=(])(?:dsh-home|\.dsh|\$\{?DSH_HOME\}?|\$env:DSH_HOME|%DSH_HOME%)\/(?:sessions|state|cache)\b/iu
const legacy = /(?:^|[\s/"'=(])\.clacky(?:\/|[\s"']|$)/iu
const generation = /(?:\blocalhost|\b127\.0\.0\.1|\[::1\]):7070\/(?:v1\/)?(?:api\/)?(?:images?|generate)(?:\b|_)/iu

// Inspect destinations, never a document's body or a patch's added text.
// This is an approval aid for recognizable operations, not a shell parser.
function requiresReview(exec: ToolExecution, importing: boolean): boolean {
  const args = exec.arguments
  if (!args || typeof args !== 'object') return false
  const protectedPath = (path: string): boolean => {
    const normalized = path.replaceAll('\\', '/')
    return internal.test(normalized) || legacy.test(normalized)
  }
  if (exec.name === 'bash' || exec.name === 'pwsh') {
    if (!('command' in args) || typeof args.command !== 'string') return false
    return importing || protectedPath(args.command) || generation.test(args.command)
      || ('workdir' in args && typeof args.workdir === 'string' && protectedPath(args.workdir))
  }
  if (exec.name === 'write' || exec.name === 'edit') {
    return 'file_path' in args && typeof args.file_path === 'string' && protectedPath(args.file_path)
  }
  if (exec.name === 'apply_patch' && 'input' in args && typeof args.input === 'string') {
    for (const match of args.input.matchAll(/^\*\*\* (?:Add File|Delete File|Update File|Move to):[ \t]*(.+)$/gmu)) {
      if (protectedPath(match[0])) return true
    }
  }
  return false
}

const en = 'This may use legacy automation or access private app data. Check the target and any charges. Use the 1.0 conversation import plugin for old chats.'
const zh = '可能调用旧版脚本或访问应用内部数据。请确认目标和费用。导入旧对话请优先使用“青狮龙虾 1.0 对话迁移”。'

/**
 * Guide explicit migration requests and require approval for matching tools.
 * @param ctx - QingClaw distribution scope that owns the listeners.
 */
export function installMigrationPolicy(ctx: Context): void {
  // The approval requirement follows a migration across continuation turns
  // and reloads. Only logged instruction sources can carry it forward.
  const migration = ctx.sessionProjections.register({
    key: 'qingclawMigrationReview',
    stateVersion: 1,
    stateSchema: z.enum(['clear', 'active', 'previous']),
    init: () => 'clear' as const,
    apply(state, event) {
      if (event.type === 'turn/end') return state === 'active' ? 'previous' : 'clear'
      if (event.type !== 'user/message' || event.surfaceOp !== 'append') return state
      const { kind } = event.data.source
      if (kind === 'qingclaw-migration') return 'active'
      if (state !== 'previous') return state
      if (kind === 'qingclaw-lean-continuation' || kind === 'qingclaw-output-continuation') return 'active'
      return kind === 'user' ? 'clear' : state
    },
  })
  ctx.on('agent/pre-step', async ({ agent, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (!isPrimaryConversation(agent.session) || decision.kind !== 'enter' || signal.aborted) return decision
    const request = decision.messages.findLast(message => message.source.kind === 'user')
    if (!request || !migrationRequest(extractTextContent(request.content, { separator: '\n' }))) return decision
    const guidance = createUserMessage({
      source: { kind: 'qingclaw-migration', form: 'instructions' },
      content: [{ type: 'text', text: handoff }],
    })
    return { ...decision, messages: [...decision.messages, guidance] }
  })
  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const decision = await next()
    if (decision.kind !== 'allow') return decision
    const importing = (exec.name === 'bash' || exec.name === 'pwsh') && !!exec.agent && isPrimaryConversation(exec.agent.session)
      && (await migration).stateOf(exec.agent.session) === 'active'
    if (!requiresReview(exec, importing)) return decision
    return { kind: 'ask', reason: en, displayReason: { en, zh } }
  }, { prepend: true })
}
