/** Turn-local guidance for explicit requests to read documents in full. */
import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'

type Language = 'zh' | 'en'
type Range = [first: number, last: number]
interface FileCoverage {
  total: number
  gaps: Range[]
  lastHint?: string
}

interface Task {
  language: Language
  files: Map<string, FileCoverage>
  pending: Set<string>
  notices: number
}

// Limit reminders even if the model changes files or keeps opening new gaps.
const MAX_FILES = 32
const MAX_NOTICES = 6
const MAX_ROWS = 3
const MAX_GAPS = 3
const MAX_INTERVALS = 64

function fullReadLanguage(message: UserMessage): Language | undefined {
  const text = extractTextContent(message.content, { separator: '\n' })
  if (/(?:不要|不必|不需要|无需|无须|不用|别|如何|怎么|为何|为什么)[^，。；\n]{0,12}(?:读|看完)/.test(text)
    || /已(?:经)?(?:通读|读完|看完|阅读完)/.test(text)
    || /\b(?:do not|don't|don’t|no need to|already|how to)\s+read\b/i.test(text)) return
  if (/(?<!普)通读(?!者)|(?:完整|逐字|从头到尾|全部)(?:地|都)?(?:阅读|读完|读一遍|看完)|(?:阅读|读完|看完)(?:整份|全文|全卷)/.test(text)
    || /(?:阅读|读完|看完)(?:所有|全部|完整|每份)(?:的)?(?:材料|文件|文档|附件|卷宗|案卷|证据|资料|笔录|合同|报告)/.test(text)
    || /(?:所有|全部|每份)(?:材料|文件|文档|附件|卷宗|案卷|证据|资料)(?:都)?(?:读完|读一遍|看完)/.test(text)) return 'zh'
  const full = /\bread\s+(?:through\s+)?(?:the\s+)?(?:entire|whole|all|every|each|full)\b/i.exec(text)
  if (full && /^[^.!?\n]{0,36}\b(?:document|file|report|attachment|page|material)s?\b/i.test(text.slice(full.index + full[0].length))) {
    return 'en'
  }
  if (/\bread\b[^.!?\n]{1,80}\bin full\b/i.test(text)) return 'en'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** Remove the actual returned line window from the file version's unread ranges.
 * @param current - ordered disjoint unread intervals.
 * @param offset - first delivered line.
 * @param end - last delivered line, inclusive.
 * @returns uncovered line intervals.
 */
export function remainingLines(current: Range[], offset: number, end: number): Range[] {
  const gaps: Range[] = []
  for (const [first, last] of current) {
    if (last < offset || first > end) gaps.push([first, last])
    else {
      if (first < offset) gaps.push([first, offset - 1])
      if (last > end) gaps.push([end + 1, last])
    }
  }
  return gaps
}

// Native read returns a contiguous line window. The request's limit can exceed
// its actual length, especially at the byte cap. Never infer coverage from it.
function recordRead(task: Task, value: unknown): void {
  if (!isRecord(value)) return
  const { path, offset, totalLines, lines } = value
  if (typeof path !== 'string' || path.length > 4096 || /[\r\n]/.test(path) || !/\.(?:md|markdown|txt|text)$/i.test(path)
    || /(?:^|[\\/])(?:AGENTS|CLAUDE|SKILL|README)\.md$/i.test(path)
    || !positiveInteger(offset) || !positiveInteger(totalLines) || !Array.isArray(lines)
    || lines.length === 0 || lines.length > totalLines - offset + 1) return
  for (const [index, line] of lines.entries()) {
    if (!isRecord(line) || line.number !== offset + index || typeof line.text !== 'string') return
  }

  let file = task.files.get(path)
  if (file === undefined || file.total !== totalLines) {
    if (file === undefined && task.files.size >= MAX_FILES) return
    file = { total: totalLines, gaps: [[1, totalLines]] }
    task.files.set(path, file)
  }
  const end = offset + lines.length - 1
  const gaps = remainingLines(file.gaps, offset, end)
  // Stop advising on heavily fragmented files instead of guessing about discarded intervals.
  file.gaps = gaps.length > MAX_INTERVALS ? [] : gaps
  task.pending.add(path)
}

function nextNotice(task: Task): UserMessage | undefined {
  const rows: string[] = []
  for (const path of task.pending) {
    task.pending.delete(path)
    const file = task.files.get(path)
    if (file === undefined || file.gaps.length === 0) continue
    const ranges = file.gaps.slice(0, MAX_GAPS).map(([start, end]) => `${start}–${end}`).join(', ')
    const hint = ranges + (file.gaps.length > MAX_GAPS ? ', …' : '')
    if (hint === file.lastHint) continue
    file.lastHint = hint
    const label = path.length > 120 ? `…${path.slice(-119)}` : path
    rows.push(`${JSON.stringify(label)}  ${hint}`)
    if (rows.length === MAX_ROWS) break
  }
  if (rows.length === 0) return
  task.notices += 1
  const zh = task.language === 'zh'
  const summary = zh ? '通读范围提示' : 'Reading coverage'
  const text = zh
    ? '本轮 read 尚未返回以下行号。若属于通读范围且未通过其他方式核对，请只补读缺口。无法核实的部分请说明。'
    : 'Lines missing from read this turn. For requested documents, fill only gaps not verified another way. State any limits.'
  return createUserMessage({
    source: { kind: 'qingclaw-read-coverage', form: 'notice', summary },
    content: [{ type: 'text', text: [text, ...rows].join('\n') }],
  })
}

/**
 * Track line numbers returned by direct read calls during a live full-read task.
 * Notices join the next admitted step without waking the agent. Line coverage
 * cannot establish comprehension, untruncated text, or reads by other tools.
 * @param ctx - QingClaw distribution context.
 */
export function installReadCoverage(ctx: Context): void {
  const tasks = new WeakMap<Session, Task>()
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') tasks.delete(session)
    if (event.type !== 'user/message' || event.data.source.kind !== 'user') return
    const language = fullReadLanguage(event.data)
    if (language === undefined) tasks.delete(session)
    else tasks.set(session, { language, files: new Map(), pending: new Set(), notices: 0 })
  })
  ctx.on('tools/result', (exec, result) => {
    if (exec.name !== 'read' || exec.parent !== undefined || exec.agent === undefined || result.isError) return
    const task = tasks.get(exec.agent.session)
    if (task !== undefined) recordRead(task, result.value)
  })
  ctx.on('agent/pre-step', async ({ agent, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted || decision.concludeAfterTools
      || decision.messages.some(message => message.source.kind === 'user')) return decision
    const task = tasks.get(agent.session)
    if (task === undefined || task.pending.size === 0) return decision
    const notice = nextNotice(task)
    if (task.notices >= MAX_NOTICES) tasks.delete(agent.session)
    if (notice === undefined) return decision
    return { ...decision, messages: [...decision.messages, notice] }
  })
}
