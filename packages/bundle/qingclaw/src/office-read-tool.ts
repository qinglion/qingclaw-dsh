/** QingClaw's read-only Office text preview, offered alongside the loaded Office tools. @module */
import { extname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-skill'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import type {} from '@deepseek-ai/dsh-working-directory'
import { installWordDocuments } from './word-documents.ts'
import { readOffice, wordParagraphs } from './office-reader.ts'
import { installWordFormat } from './word-format.ts'
import { installWordLayoutReview } from './word-layout-review.ts'
import { isOfficeTool } from './office-tool-compat.ts'

const parameters = {
  input: { type: 'string', required: true, description: 'Path to a PPTX or XLSX file. For Word, use read directly.' },
  sheet: { type: 'string', description: 'Exact worksheet name. Defaults to the first visible sheet. Hidden sheets require an explicit name.' },
  start: { type: 'integer', description: 'First slide or worksheet row, starting at 1.' },
  end: { type: 'integer', description: 'Last slide or worksheet row, inclusive.' },
  offset: { type: 'integer', description: 'For an oversized item only, repeat the offset returned in next.' },
} as const

/**
 * Offer office_read to Agents loading the Office skill, including direct invocation and resumed native sessions.
 * @param ctx - distribution plugin scope owning the tool and its activation listeners.
 */
export function installOfficeReader(ctx: Context): void {
  const preview = installWordDocuments(ctx)
  const tools = new AgentToolRegistry()
  ctx.effect(() => tools.register(defineTool({
    name: 'office_read',
    description: 'Read PPTX or XLSX text locally first. Includes PowerPoint speaker notes, '
      + 'Excel formulas and saved values. When truncated, use next.start and next.offset with the same input, sheet and end. '
      + 'Use document_render to inspect images, charts and layout, and document_recalculate for missing or stale values.',
    parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    presentCall: args => ({ card: 'generic', title: 'Read ' + args.input, kind: 'read', locations: [{ path: args.input }] }),
    async execute(args, { agent, signal }) {
      const files = ctx.get('fs')
      const directory = ctx.get('workingDirectory')
      if (!agent || !files || !directory || !ctx.tools.getRegistration('document_render', agent)) {
        throw new ToolContextUnavailableError('Load the office skill in a session with workspace file access.')
      }
      const ext = extname(args.input).toLowerCase()
      if (!['.doc', '.docx', '.pptx', '.xlsx'].includes(ext)) throw new ToolArgsError(['Use document_convert to create a DOCX, PPTX or XLSX first.'])
      if (Object.keys(args).some(key => !Object.hasOwn(parameters, key))) throw new ToolArgsError(['Unknown office_read parameter.'])
      if (args.sheet !== undefined && (ext !== '.xlsx' || !args.sheet)) throw new ToolArgsError(['sheet requires a worksheet name in an XLSX file.'])
      const { start = 1, end = Number.MAX_SAFE_INTEGER, offset = 0 } = args
      if (![start, end, offset].every(Number.isSafeInteger) || start < 1 || end < start || offset < 0) {
        throw new ToolArgsError(['Use positive, ordered start and end indexes and a nonnegative offset.'])
      }
      const cwd = await directory.ensure(agent, signal)
      const target = await files.resolve(args.input, { cwd, signal })
      if (ext === '.doc' || ext === '.docx') {
        const info = await files.stat(target, signal)
        if (info?.type !== 'file') throw new ToolArgsError(['Choose an existing Word document.'])
        const view = await preview({ fs: files, target, info, agent, signal })
        return wordParagraphs(view.paragraphs, args)
      }
      const bytes = await files.readBytes(target, signal, 20 * 1024 * 1024)
      signal.throwIfAborted()
      return readOffice(bytes, ext, args)
    },
  })), 'qingclaw.office-read')
  installWordFormat(ctx, tools)
  const namesFor = installWordLayoutReview(ctx, tools)
  ctx.tools.include(tools)
  const activate = (agent: Agent): void => { tools.set(agent, [...namesFor(agent), 'word_format']) }
  ctx.on('tools/result', (exec, result) => {
    const args = exec.arguments
    if (exec.agent && exec.name === 'skill' && !result.isError && args && typeof args === 'object' && 'name' in args && args.name === 'office') {
      activate(exec.agent)
    }
  })
  ctx.on('session/event', (session, event) => {
    // The preset may publish document_render after our skill or resume listener.
    // Refresh before the loop captures its next tool set, in either plugin order.
    const invoked = event.type === 'user/message' && event.data.source.kind === 'skill-invocation' && event.data.source.name === 'office'
    if (!invoked && event.type !== 'step/end' && event.type !== 'turn/start') return
    const agent = ctx.agents.get(session.id)
    if (agent?.session === session && (invoked || tools.get('office_read', agent))) activate(agent)
  })
  const restore = (agent: Agent): void => {
    const names: unknown = agent.session.requestHeader()?.tools
    if (Array.isArray(names) && names.some((tool: unknown) => typeof tool === 'object' && tool !== null
      && 'name' in tool && isOfficeTool(tool.name))) activate(agent)
  }
  ctx.on('agent/created', ({ agent }) => { restore(agent) })
  for (const agent of ctx.agents.list()) restore(agent)
}
