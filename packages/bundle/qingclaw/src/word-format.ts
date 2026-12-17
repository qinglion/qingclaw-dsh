/** Batch ordinary Word formatting into one new document in the active workspace. @module */
import { extname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-plan-mode'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { formatWord, type WordFormatOptions } from './word-format-engine.ts'
import { withLegacyWord, wordSourceFor } from './word-legacy.ts'

const ruleProperties = {
  start: { type: 'integer', description: 'First body paragraph number from read, including tables. Use Word paragraph IDs, not Markdown line numbers.' },
  end: { type: 'integer', description: 'Last body paragraph, inclusive. Defaults to the last in the body.' },
  styleId: { type: 'string', description: 'Match only paragraphs with this exact explicit Word paragraph style ID.' },
  font: { type: 'string', description: 'Font name for East Asian and Western text.' },
  sizePt: { type: 'number', description: 'Font size in points, 1 to 200, in half-point increments.' },
  bold: { type: 'boolean' },
  align: { type: 'string', enum: ['left', 'center', 'right', 'both'], description: 'Use both for justified text.' },
  lineSpacing: { type: 'number', description: 'Line spacing multiplier, 0.5 to 10.' },
  beforePt: { type: 'number', description: 'Space before in points, 0 to 1000.' },
  afterPt: { type: 'number', description: 'Space after in points, 0 to 1000.' },
  firstLineChars: { type: 'number', description: 'First line indent in characters, 0 to 100.' },
} as const

const parameters = {
  input: { type: 'string', required: true, description: 'Source DOC or DOCX path.' },
  output: { type: 'string', required: true, description: 'New DOCX path inside the workspace. Existing files are never overwritten.' },
  rules: {
    type: 'array', description: 'Up to 32 rules in order. Without a selection, a rule applies to the full body including tables. Later rules override only specified properties.',
    items: { type: 'object', additionalProperties: false, properties: ruleProperties },
  },
  marginsMm: {
    type: 'object', additionalProperties: false, description: 'Page margins for all sections in millimeters, 0 to 100. Omit unchanged sides.',
    properties: { top: { type: 'number' }, right: { type: 'number' }, bottom: { type: 'number' }, left: { type: 'number' } },
  },
} as const

function checkNumber(value: number | undefined, min: number, max: number, label: string): void {
  if (value !== undefined && (!Number.isFinite(value) || value < min || value > max)) {
    throw new ToolArgsError([`${label} must be between ${min} and ${max}.`])
  }
}

function validate({ rules = [], marginsMm }: WordFormatOptions): void {
  const margins = Object.values(marginsMm ?? {})
  if (marginsMm && !margins.length) throw new ToolArgsError(['Specify at least one margin or omit marginsMm.'])
  if (!rules.length && !margins.length) throw new ToolArgsError(['Specify formatting rules or page margins.'])
  if (rules.length > 32) throw new ToolArgsError(['Use at most 32 formatting rules.'])
  for (const margin of margins) checkNumber(margin, 0, 100, 'Margin in mm')
  for (const rule of rules) {
    const { start = 1, end = Number.MAX_SAFE_INTEGER, styleId, ...changes } = rule
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
      throw new ToolArgsError(['Use positive paragraph numbers with start no greater than end.'])
    }
    if (!Object.keys(changes).length) throw new ToolArgsError(['Each rule needs at least one formatting property.'])
    for (const name of [styleId, rule.font]) {
      if (name !== undefined && (!name.trim() || name.length > 128 || /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(name))) {
        throw new ToolArgsError(['Specify a valid font name or style ID of up to 128 characters.'])
      }
    }
    checkNumber(rule.sizePt, 1, 200, 'sizePt')
    if (rule.sizePt !== undefined && !Number.isInteger(rule.sizePt * 2)) throw new ToolArgsError(['Use half-point increments for sizePt.'])
    checkNumber(rule.lineSpacing, 0.5, 10, 'lineSpacing')
    checkNumber(rule.beforePt, 0, 1000, 'beforePt')
    checkNumber(rule.afterPt, 0, 1000, 'afterPt')
    checkNumber(rule.firstLineChars, 0, 100, 'firstLineChars')
  }
}

/**
 * Register the batch formatter alongside the other skill-scoped Office tools.
 * @param ctx - QingClaw distribution scope with the active filesystem and policies.
 * @param tools - agent-scoped Office registry.
 */
export function installWordFormat(ctx: Context, tools: AgentToolRegistry): void {
  ctx.effect(() => tools.register(defineTool({
    name: 'word_format',
    description: 'Format a Word file into a new DOCX, keeping the original and its wording. Use read for Word paragraph numbers. '
      + 'This does not edit wording, create tracked changes or inspect rendered pages. Verify the saved document with read and structural checks.',
    parameters,
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    presentCall: args => ({ card: 'generic', title: 'Format ' + args.input, kind: 'edit', locations: [{ path: args.output }] }),
    async execute(args, { agent, signal }) {
      const files = ctx.get('fs')
      const directory = ctx.get('workingDirectory')
      if (!agent || !files || !directory || !ctx.tools.get('document_render', agent)) {
        throw new ToolContextUnavailableError('Load the office skill in a writable workspace.')
      }
      if (Object.keys(args).some(key => !Object.hasOwn(parameters, key))) throw new ToolArgsError(['Unknown word_format parameter.'])
      const ext = extname(args.input).toLowerCase()
      if ((ext !== '.doc' && ext !== '.docx') || extname(args.output).toLowerCase() !== '.docx') {
        throw new ToolArgsError(['Use a DOC or DOCX input and a new DOCX output.'])
      }
      validate(args)
      const plan = (ctx.get('agentPresets')?.serviceFor(agent, 'planMode') ?? ctx.get('planMode'))?.get(agent)
      const policy = ctx.get('sandboxPolicy')?.resolve({ session: agent.session })
      if (plan?.active || plan?.pending || policy?.mode === 'read-only' || (files.sandboxMode !== undefined && !policy)) {
        throw new ToolContextUnavailableError('Word formatting requires permission to create a file in this workspace.')
      }
      const cwd = await directory.ensure(agent, signal)
      const input = await files.resolve(args.input, { cwd, signal })
      const output = await files.resolve(args.output, { cwd, signal })
      if (!files.contains(await files.resolve(cwd, { signal }), output)) throw new ToolArgsError(['Save the copy inside the current workspace.'])
      if (output.targetKey === input.targetKey || await files.stat(output, signal)) {
        throw new ToolArgsError(['Choose a new output path. Existing files cannot be overwritten.'])
      }
      const info = await files.stat(input, signal)
      if (info?.type !== 'file') throw new ToolArgsError(['Choose an existing Word document.'])
      const source = await wordSourceFor({ fs: files, info, target: input, signal })
      const result = ext === '.doc'
        ? await withLegacyWord(source, signal, docx => formatWord(docx, args, signal))
        : await formatWord(source, args, signal)
      if ((await files.stat(input, signal))?.version !== info.version) {
        throw new ToolArgsError(['The Word source changed during formatting. Read the latest version and try again.'])
      }
      signal.throwIfAborted()
      await files.writeBytes(output, result.bytes, { kind: 'createIfAbsent' }, signal, policy)
      return JSON.stringify({
        output: output.displayPath, bytes: result.bytes.length, paragraphs: result.paragraphs, runs: result.runs, sections: result.sections,
      })
    },
  })), 'qingclaw.word-format')
}
