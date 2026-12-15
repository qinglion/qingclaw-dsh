/** QingClaw's read-only Office text preview, offered alongside the loaded Office tools. @module */
import { extname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-skill'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import type {} from '@deepseek-ai/dsh-working-directory'
import { readOffice } from './office-reader.ts'
import { isOfficeTool } from './office-tool-compat.ts'

const parameters = {
  input: { type: 'string', required: true, description: 'Path to a DOCX, PPTX or XLSX file. Convert older formats first.' },
  sheet: { type: 'string', description: 'Exact worksheet name. Defaults to the first visible sheet. Hidden sheets require an explicit name.' },
  start: { type: 'integer', description: 'First paragraph, slide or worksheet row, starting at 1.' },
  end: { type: 'integer', description: 'Last paragraph, slide or worksheet row, inclusive.' },
  offset: { type: 'integer', description: 'For an oversized item only, repeat the offset returned in next.' },
} as const

/**
 * Offer office_read to Agents loading the Office skill, including direct invocation and resumed native sessions.
 * @param ctx - distribution plugin scope owning the tool and its activation listeners.
 */
export function installOfficeReader(ctx: Context): void {
  const tools = new AgentToolRegistry()
  ctx.effect(() => tools.register(defineTool({
    name: 'office_read',
    description: 'Read DOCX, PPTX or XLSX text locally first. Includes Word headers and footers, PowerPoint speaker notes, '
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
      if (!agent || !files || !directory || !ctx.tools.registered('document_render', agent)) {
        throw new ToolContextUnavailableError('Load the office skill in a session with workspace file access.')
      }
      const ext = extname(args.input).toLowerCase()
      if (!['.docx', '.pptx', '.xlsx'].includes(ext)) throw new ToolArgsError(['Use document_convert to create a DOCX, PPTX or XLSX first.'])
      if (Object.keys(args).some(key => !Object.hasOwn(parameters, key))) throw new ToolArgsError(['Unknown office_read parameter.'])
      if (args.sheet !== undefined && (ext !== '.xlsx' || !args.sheet)) throw new ToolArgsError(['sheet requires a worksheet name in an XLSX file.'])
      const { start = 1, end = Number.MAX_SAFE_INTEGER, offset = 0 } = args
      if (![start, end, offset].every(Number.isSafeInteger) || start < 1 || end < start || offset < 0) {
        throw new ToolArgsError(['Use positive, ordered start and end indexes and a nonnegative offset.'])
      }
      const cwd = await directory.ensure(agent, signal)
      const target = await files.resolve(args.input, { cwd, signal })
      const bytes = await files.readBytes(target, signal, 20 * 1024 * 1024)
      signal.throwIfAborted()
      return readOffice(bytes, ext, args)
    },
  })), 'qingclaw.office-read')
  ctx.tools.include(tools)
  const activate = (agent: Agent): void => { tools.set(agent, ['office_read']) }
  ctx.on('tools/result', (exec, result) => {
    const args = exec.arguments
    if (exec.agent && exec.name === 'skill' && !result.isError && args && typeof args === 'object' && 'name' in args && args.name === 'office') {
      activate(exec.agent)
    }
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message' || event.data.source.kind !== 'skill-invocation' || event.data.source.name !== 'office') return
    const agent = ctx.agents.get(session.id)
    if (agent?.session === session) activate(agent)
  })
  const restore = (agent: Agent): void => {
    const names: unknown = agent.session.requestHeader()?.tools
    if (Array.isArray(names) && names.some((tool: unknown) => typeof tool === 'object' && tool !== null
      && 'name' in tool && isOfficeTool(tool.name))) activate(agent)
  }
  ctx.on('agent/created', ({ agent }) => { restore(agent) })
  for (const agent of ctx.agents.list()) restore(agent)
}
