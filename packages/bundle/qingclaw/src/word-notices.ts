/** Describe only explicit uploads and known Word tool outputs, never arbitrary paths in chat or stdout. @module */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage, lastAssistantStreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { Session } from '@deepseek-ai/dsh-session'
import type { PostToolDecision } from '@deepseek-ai/dsh-tools'
import { remainingLines } from './read-coverage.ts'
import type { WordAccess, WordState, WordTask } from './word-documents.ts'
import type { WordPreview } from './word-preview.ts'

function note(text: string, summary = 'Word 文本预览') {
  return createUserMessage({
    source: { kind: 'qingclaw-word-preview', form: 'notice', summary },
    content: [{ type: 'text', text }],
  })
}

// Limit the shortcut to unambiguous Word work. Leave mixed inputs, explicit
// visual review and export requests on the ordinary Office route.
function wordTextOnly(message: UserMessage, text: string): boolean {
  const files = message.content.filter(block => block.type === 'file')
  if (!files.length && !/(?:\.docx?\b|\bword\b)/iu.test(text)) return false
  if (files.some(file => !/\.docx?$/iu.test(file.attachment.name))) return false
  if (message.content.some(block => block.type === 'image')) return false
  const exportOrMixed = /pdf|pptx?|xlsx?|excel|powerpoint|odt|格式转换|导出为|convert|export/iu
  const layout = /排版|版[式面]|预览|外观|样式|美化|字体|字号|行距|页边距|渲染|目检|打印|分页|跨页|页[眉脚码数]|逐页|第.{1,6}页|复刻|对齐|溢出|重叠|截断/u
  const pictures = /签[名字章]|盖章|印章|图[片表像]|截图|扫描|照[片相]|视觉|插图|水印|手写/u
  const visual = /layout|visual|inspect|render|image|photo|screenshot|signature|page|print|preview|typography/iu
  return ![exportOrMixed, layout, pictures, visual].some(pattern => pattern.test(text))
}

function taskFor(message: UserMessage): WordTask {
  const text = extractTextContent(message.content, { separator: '\n' })
  const exclude = /(?:不(?:用|要|必|需)|无需|跳过|忽略).{0,10}(?:图片|识图|截图|OCR|插图)/iu.test(text)
    || /只(?:需|要)?(?:读|看|改|修改|润色)(?:纯)?(?:文字|文本|正文)|(?:skip|ignore|without) (?:images|pictures|ocr)/iu.test(text)
  const complete = /(?<!普)通读(?!者)|(?:完整|全面|全部|所有|逐[份张页一]|全卷|全文).{0,16}(?:审[阅查核]|核对|阅读|读完|证据|案卷|材料|图片|截图)/u.test(text)
    || /(?:审阅|核对|阅读|查看|检查|读完).{0,8}(?:全部|所有|整份|全文|全卷)/u.test(text)
    || /\b(?:all|entire|every|whole|full)\b.{0,20}\b(?:evidence|documents?|files?|images?|review)\b/iu.test(text)
  const all = complete && !/(?:不要|无需|不必|不用|不需要|如何|怎么).{0,6}(?:通读|全部|全面|完整)|(?:do not|don't|how to) read/iu.test(text)
  const formatOnly = /字体|字号|行距|页边距|排版|润色|(?:修改|调整|套用|只改)格式|format(?:ting)? only/iu.test(text)
    && !/(?:读取|识别|提取|查看|核对|审阅|根据).{0,12}(?:图片|截图|附图|扫描|图中|证据)|OCR/iu.test(text)
  return { textOnly: wordTextOnly(message, text), skipPictures: exclude || (!all && formatOnly), all, files: new Map() }
}

/** Track each new file version independently, even if its length did not change.
 * @param task - active user request.
 * @param path - canonical execution-world source path.
 * @param version - current version from the filesystem.
 * @param count - embedded image occurrences.
 * @returns this version's text and image coverage.
 */
export function trackWord(task: WordTask | undefined, path: string, version: string, count: number): WordState {
  if (task && count && !task.skipPictures) task.textOnly = false
  const previous = task?.files.get(path)
  if (previous?.version === version) return previous
  const state: WordState = { path, count, version, done: new Set(), uncertain: new Set() }
  if (task && (previous || task.files.size < 64)) task.files.set(path, state)
  return state
}

function recordWindow(task: WordTask, value: unknown) {
  if (!value || typeof value !== 'object' || !('path' in value) || typeof value.path !== 'string') return
  const file = task.files.get(value.path)
  if (!file || !('lines' in value) || !Array.isArray(value.lines) || !value.lines.length
    || !('offset' in value) || typeof value.offset !== 'number'
    || !('totalLines' in value) || typeof value.totalLines !== 'number') return
  const gaps = remainingLines(file.gaps ?? [[1, value.totalLines]], value.offset, value.offset + value.lines.length - 1)
  if (gaps.length <= 64) file.gaps = gaps
}

function outputPath(tool: string, args: unknown, result: unknown) {
  if (tool === 'word_format' && args && typeof args === 'object' && 'output' in args) return args.output
  if (tool === 'document_convert' && result && typeof result === 'object' && 'file' in result) return result.file
}

/**
 * Warm versioned previews without putting entire documents or pictures in every prompt.
 * @param ctx - scope owning the registered hooks.
 * @param preview - shared local reader enforcing the same budgets as explicit reads.
 * @param tasks - active request and image progress by session.
 */
export function installWordNotices(
  ctx: Context, preview: (access: WordAccess) => Promise<WordPreview>, tasks: WeakMap<Session, WordTask>,
): void {
  const seen = new WeakSet<WordTask>()
  const verifyText = '本次只需用 read 回读 Word 原件核对正文、金额和表格。内容无误即可交付，无需渲染、转 PDF 或用脚本和副本反复检查版式。'
  ctx.tools.guard((exec) => {
    if (!exec.agent || !tasks.get(exec.agent.session)?.textOnly) return
    const args = exec.arguments
    if (!args || typeof args !== 'object' || !('input' in args) || typeof args.input !== 'string'
      || !/\.docx?$/iu.test(args.input)) return
    if (exec.name === 'document_render' || exec.name === 'office_render' || exec.name === 'word_layout_review'
      || ((exec.name === 'document_convert' || exec.name === 'office_convert') && 'format' in args && args.format === 'pdf')) {
      return verifyText
    }
  })
  async function describe(agent: Agent, path: string, signal: AbortSignal, task?: WordTask) {
    const fs = ctx.get('fs')
    const directory = ctx.get('workingDirectory')
    if (!fs || !directory) return
    const label = JSON.stringify(path)
    try {
      const cwd = await directory.ensure(agent, signal)
      const target = await fs.resolve(path, { cwd, signal })
      const info = await fs.stat(target, signal)
      if (info?.type !== 'file') return
      const view = await preview({ agent, fs, target, info, signal })
      if (task) trackWord(task, fs.processPath(target), info.version, view.images.length)
      return label + ' → Markdown 预览，正文 ' + String(view.textLength) + ' 字，图片 ' + String(view.images.length)
        + ' 张。直接 read 原件路径获取内容，IMG 为未读图片位置，修改和交付使用 Word 原件。'
    } catch {
      signal.throwIfAborted()
      if (task) task.textOnly = false
      // An encrypted or damaged upload must not prevent the rest of the prompt being sent.
      return label + ' 预览失败，直接 read 原件获取详细原因。不可声称已核对。'
    }
  }
  ctx.on('agent/pre-step', async ({ agent, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || decision.concludeAfterTools || signal.aborted) return decision
    const message = decision.messages.findLast(item => item.source.kind === 'user')
    if (!message) return decision
    tasks.delete(agent.session)
    if (!agent.ctx.tools.get('read', agent)) return decision
    const task = taskFor(message)
    tasks.set(agent.session, task)
    const attachments = ctx.get('attachments')
    const fs = ctx.get('fs')
    const rows: string[] = []
    for (const block of message.content) {
      if (!attachments || !fs) break
      if (block.type !== 'file' || !/\.docx?$/iu.test(block.attachment.name)) continue
      if (rows.length === 8) {
        rows.push('其余 Word 附件可直接 read 原件路径，按需生成预览。')
        break
      }
      try {
        const source = attachments.fileHostPath(block.attachment)
        const path = source && fs.processPathFromHostPath(source)
        if (path) {
          const row = await describe(agent, path, signal, task)
          if (row) rows.push(row)
        }
      } catch {
        signal.throwIfAborted()
        // An invalid attachment falls back to the normal file handle.
      }
    }
    if (task.textOnly) rows.push(verifyText)
    if (!rows.length) return decision
    return { ...decision, messages: [...decision.messages, note(rows.join('\n'))] }
  })
  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const decision = await next()
    if (decision.kind !== 'accept' || result.isError || !exec.agent || exec.signal.aborted) return decision
    const path = outputPath(exec.name, exec.arguments, result.value)
    if (typeof path !== 'string' || !/\.docx?$/iu.test(path)) return decision
    const row = await describe(exec.agent, path, exec.signal)
    if (!row) return decision
    return { ...decision, additionalContexts: [...decision.additionalContexts ?? [], note(row, 'Word 文件回读')] }
  })
  ctx.on('tools/result', (exec, result) => {
    if (!exec.agent || exec.name !== 'read') return
    const task = tasks.get(exec.agent.session)
    if (result.isError) {
      if (task && exec.arguments && typeof exec.arguments === 'object' && 'file_path' in exec.arguments
        && typeof exec.arguments.file_path === 'string' && /\.docx?$/iu.test(exec.arguments.file_path)) task.textOnly = false
      return
    }
    if (!task?.all || (exec.arguments && typeof exec.arguments === 'object' && 'images' in exec.arguments)) return
    recordWindow(task, result.value)
  })
  ctx.on('agent/turn-stopping', ({ agent, signal }) => {
    const task = tasks.get(agent.session)
    if (!task?.all || !task.completed || signal.aborted || seen.has(task)) return
    const rows = []
    for (const file of task.files.values()) {
      const missing = []
      if (!file.gaps) missing.push('正文未读')
      else if (file.gaps.length) missing.push('未读行 ' + file.gaps.slice(0, 3).map(([a, b]) => String(a) + '–' + String(b)).join('、'))
      if (!task.skipPictures && file.done.size < file.count) {
        missing.push('图片共 ' + String(file.count) + ' 张，已返回 ' + String(file.done.size)
          + ' 张，待复核 ' + String(file.uncertain.size) + ' 张')
      }
      if (!missing.length) continue
      rows.push(JSON.stringify(file.path) + ' ' + missing.join('，'))
      if (rows.length === 4) break
    }
    if (!rows.length) return
    seen.add(task)
    agent.steer(note(rows.join('\n') + '\n若属审阅范围且未以其他方式核对，用 read 按行号或图片编号补读。无法核实时明确说明范围。', 'Word 核对进度'))
  })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') tasks.delete(session)
    const task = tasks.get(session)
    if (task && event.type === 'assistant/message') {
      task.completed = lastAssistantStreamChunk(event.data.stream, 'finish')?.reason.kind === 'stop'
        && !event.data.message.content.some(block => block.type === 'tool-call')
    }
  })
}
