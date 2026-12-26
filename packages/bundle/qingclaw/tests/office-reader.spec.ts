import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createTestAgent, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { PtcInspectableValue, PtcRuntime, type PtcRunRequest, type PtcRunResult, type PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as QingclawSkills from '@qinglion/dsh-qingclaw-skills'
import * as ToolDocument from '@deepseek-ai/dsh-tool-document'
import * as ToolSkill from '@deepseek-ai/dsh-tool-skill'
import { strToU8, zipSync } from 'fflate'
import { describe, expect, it, onTestFinished } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as Qingclaw from '../src/index.ts'
import { readOffice } from '../src/office-reader.ts'

function zip(parts: Record<string, string>) {
  return zipSync(Object.fromEntries(Object.entries(parts).map(([name, xml]) => [name, strToU8(xml)])))
}

const letter = zip({
  'word/document.xml': '<w:document><w:body><w:p><a:blip r:embed="rId1"/></w:p><w:p><w:t>正文</w:t></w:p></w:body></w:document>',
  'word/_rels/document.xml.rels': '<Relationships><Relationship Id="r2" Target="header1.xml"/><Relationship Id="r3" Target="footer2.xml"/></Relationships>',
  'word/header1.xml': '<w:hdr><w:p><w:t>Heading</w:t></w:p></w:hdr>',
  'word/footer2.xml': '<w:ftr><w:p><w:t>Signature</w:t></w:p></w:ftr>',
})

class OfficeRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fixture'
  resolve(request: PtcRunRequest): PtcRunSpec {
    return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: request.timeoutMs ?? 5000 }
  }
  async run(request: PtcRunRequest): Promise<PtcRunResult> {
    const tools = request.bindings[0]!.functions
    if (request.program.startsWith('read:')) {
      const result = await tools.read!({ file_path: request.program.slice(5) })
      const data = result instanceof PtcInspectableValue ? result.value : result
      return { output: [{ type: 'text', text: JSON.stringify(data) }] }
    }
    const result = request.program === 'load'
      ? await tools.skill!({ name: 'office' })
      : await tools.office_read!({ input: request.program, start: 3, end: 3 })
    const value = result instanceof PtcInspectableValue ? result.value : result
    return { output: [{ type: 'text', text: JSON.stringify(value) }] }
  }
}

describe('Office text previews', () => {
  it('preserves a picture-only paragraph and header and footer positions', () => {
    expect(readOffice(letter, '.docx', {})).toBe([
      '{"unit":"paragraph"}', '1 document [image]', '2 document 正文', '3 header1 Heading', '4 footer2 Signature',
      '{"truncated":false,"emptyRange":false}',
    ].join('\n'))
  })

  it('uses presentation order and keeps the right speaker notes with a selected slide', () => {
    const file = zip({
      'ppt/presentation.xml': '<p:presentation><p:sldId r:id="b"/><p:sldId r:id="a"/></p:presentation>',
      'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="a" Target="slides/slide1.xml"/><Relationship Id="b" Target="slides/slide2.xml"/></Relationships>',
      'ppt/slides/slide1.xml': '<p:sld><a:p><a:t>First file</a:t></a:p></p:sld>',
      'ppt/slides/slide2.xml': '<p:sld><a:p><a:t>Second file</a:t></a:p><a:blip r:embed="rId1"/></p:sld>',
      'ppt/slides/_rels/slide2.xml.rels': '<Relationships><Relationship Id="r3" Target="../notesSlides/notesSlide2.xml"/></Relationships>',
      'ppt/notesSlides/notesSlide2.xml': '<p:notes><a:p><a:t>Note B</a:t></a:p></p:notes>',
    })
    const text = readOffice(file, '.pptx', { start: 1, end: 1 })
    expect(text).toContain('1 Second file\n[image rId1]\nNotes: Note B')
    expect(text).not.toContain('First file')
  })

  it('retains cell addresses, formula cache state and drawing anchors and requires a name for a hidden sheet', () => {
    const file = zip({
      'xl/workbook.xml': '<workbook><sheet name="private" state="hidden" r:id="a"/><sheet name="public" r:id="b"/></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="a" Target="worksheets/sheet1.xml"/><Relationship Id="b" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
      'xl/worksheets/sheet1.xml': '<worksheet><row r="1"><c r="A1" t="inlineStr"><is><t>SECRET</t></is></c></row></worksheet>',
      'xl/worksheets/sheet2.xml': '<worksheet><row r="1"><c r="B1" t="s"><v>0</v></c></row><row r="5"><c r="A5"><f>B1</f></c><c r="C5"><f>1+1</f><v>2</v></c></row></worksheet>',
      'xl/sharedStrings.xml': '<sst><si><t>total</t></si></sst>',
      'xl/worksheets/_rels/sheet2.xml.rels': '<Relationships><Relationship Id="a" Target="../drawings/drawing1.xml"/></Relationships>',
      'xl/drawings/drawing1.xml': '<wsDr><oneCellAnchor><from><col>4</col><row>1</row></from></oneCellAnchor></wsDr>',
    })
    const text = readOffice(file, '.xlsx', {})
    expect(text).toContain('"name":"private","state":"hidden"')
    expect(text).not.toContain('SECRET')
    expect(text).toContain('1 B1 total')
    expect(text).toContain('2 [drawing column 5]')
    expect(text).toContain('5 A5 =B1 [cached missing]\tC5 =1+1 [cached 2]')
    expect(readOffice(file, '.xlsx', { sheet: 'private' })).toContain('SECRET')
    expect(readOffice(file, '.xlsx', { start: 5 })).not.toContain('B1 total')
    expect(() => readOffice(file, '.xlsx', { sheet: 'unknown' })).toThrow('existing sheet')
  })

  it('continues a single long paragraph without dropping text', () => {
    const body = 'A🧩'.repeat(3500)
    const file = zip({ 'word/document.xml': '<document><p><t>' + body + '</t></p></document>' })
    const first = readOffice(file, '.docx', {})
    expect(first.length).toBeLessThanOrEqual(7500)
    const cursor = JSON.parse(first.split('\n').at(-1)!) as { truncated: boolean; next: { start: number; offset: number } }
    expect(cursor.truncated).toBe(true)
    const second = readOffice(file, '.docx', cursor.next)
    expect(first.split('\n')[1]!.slice(2) + second.split('\n')[1]!.slice(2)).toBe('document ' + body)
    expect(second).toContain('"truncated":false')
  })

  it('reports an empty range, skips external references and continues from the next complete entry', () => {
    const file = zip({
      'word/document.xml': '<document><p><t>' + 'a'.repeat(5000) + '</t></p><p><t>' + 'b'.repeat(4000) + '</t></p></document>',
      'word/_rels/document.xml.rels': '<Relationships><Relationship Id="ext" TargetMode="External" Target="header1.xml"/></Relationships>',
      'word/header1.xml': '<hdr><p><t>external</t></p></hdr>',
    })
    expect(readOffice(file, '.docx', {})).toContain('"next":{"start":2,"offset":0}')
    expect(readOffice(file, '.docx', { start: 2 })).toContain('2 document bbbb')
    expect(readOffice(file, '.docx', { start: 3 })).toContain('"emptyRange":true')
    expect(() => readOffice(file, '.docx', { start: 3, offset: 1 })).toThrow('offset')
  })

  it('rejects unsupported archive structures, entity declarations and oversized XML, and ignores image bodies', () => {
    const path = 'word/document.xml'
    expect(() => readOffice(new Uint8Array(22), '.docx', {})).toThrow()
    expect(() => readOffice(zip({ [path]: '<bogus/>' }), '.docx', {})).toThrow('structure')
    expect(() => readOffice(zip({ [path]: '<!DOCTYPE r><r/>' }), '.docx', {})).toThrow('document type')
    expect(() => readOffice(zip({ '../broken.xml': '<a/>' }), '.docx', {})).toThrow('archive entries')
    expect(() => readOffice(zip({ [path]: '<w:body>'.repeat(70) }), '.docx', {})).toThrow('complex')
    const large = 'a'.repeat(8 * 1024 * 1024 + 1)
    expect(() => readOffice(zip({ [path]: large }), '.docx', {})).toThrow('8 MiB')
    expect(readOffice(zip({ [path]: '<document><p><t>ok</t></p></document>', 'word/media/image1.png': large }), '.docx', {})).toContain('ok')
  })

  it.each([
    'office_convert', 'office_render', 'office_recalculate', 'document_convert', 'document_render', 'document_recalculate',
    'run_code', 'office_export',
  ])(
    'restores the reader alongside the document tools for a session declaring only %s', async (name) => {
      const ctx = new Context()
      onTestFinished(() => ctx.fiber.dispose())
      await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
      await ctx.plugin(AgentLoop, {})
      await ctx.plugin(ToolDocument)
      const bundle = await ctx.plugin(Qingclaw)
      const config = { provider: 'mock', model: 'mock' }
      ctx.llm.registerAdapter(['mock'], new MockAdapter([]))
      const agent = await createTestAgent(ctx, brandString<SessionId>('office-resume'), config)
      agent.session.append('request/header', { reason: 'initial', header: {
        config, tools: [{ name, description: 'Prior tool', parameters: { type: 'object' } }],
      } })
      await agentEvents(ctx, agent).serial('agent/created', { source: 'resume' })
      const restored = name !== 'run_code' && name !== 'office_export'
      expect(Boolean(ctx.tools.getRegistration('document_render', agent))).toBe(restored)
      expect(Boolean(ctx.tools.getRegistration('office_read', agent))).toBe(restored)
      expect(Boolean(ctx.tools.getRegistration('word_format', agent))).toBe(restored)
      await bundle.dispose()
      expect(ctx.tools.getRegistration('office_read', agent)).toBeUndefined()
      expect(ctx.tools.getRegistration('word_format', agent)).toBeUndefined()
      await ctx.plugin(Qingclaw)
      expect(Boolean(ctx.tools.getRegistration('office_read', agent))).toBe(restored)
      expect(Boolean(ctx.tools.getRegistration('word_format', agent))).toBe(restored)
    },
  )

  it('admits the reader only for the agent invoking /office and validates the selection before reading', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(AgentLoop, {})
    await ctx.plugin(SkillRegistry)
    await ctx.plugin(QingclawSkills)
    await ctx.plugin(ToolSkill)
    await ctx.plugin(Qingclaw)
    await ctx.plugin(ToolDocument)
    const adapter = new MockAdapter([textResponse('Ready'), textResponse('Done')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const config = { provider: 'mock', model: 'mock' }
    const agent = await createTestAgent(ctx, brandString<SessionId>('office-invoked'), config)
    const other = await createTestAgent(ctx, brandString<SessionId>('office-unrelated'), config)
    for (const text of ['/office', 'Continue']) {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await agent.whenIdle()
    }
    expect(adapter.requests[0]?.tools?.map(tool => tool.name)).not.toContain('office_read')
    expect(adapter.requests[1]?.tools?.map(tool => tool.name)).toContain('office_read')
    expect(ctx.tools.get('office_read', other)).toBeUndefined()
    expect(ctx.tools.get('word_format', other)).toBeUndefined()
    const input = 'draft.docx'
    expect(ctx.tools.get('office_read', agent)?.presentCall?.({ input })).toEqual({
      card: 'generic', title: 'Read draft.docx', kind: 'read', locations: [{ path: input }],
    })

    const invalidSheet = 'sheet requires a worksheet name in an XLSX file.'
    const invalidRange = 'Use positive, ordered start and end indexes and a nonnegative offset.'
    const cases = [
      [{ input: 'legacy.ppt' }, 'Use document_convert to create a DOCX, PPTX or XLSX first.'],
      [{ input, pages: [1] }, 'Unknown office_read parameter.'],
      [{ input, sheet: 'Data' }, invalidSheet],
      [{ input: 'book.xlsx', sheet: '' }, invalidSheet],
      [{ input, start: 0 }, invalidRange],
      [{ input, start: 3, end: 2 }, invalidRange],
      [{ input, offset: -1 }, invalidRange],
      [{ input, offset: Number.MAX_SAFE_INTEGER + 1 }, invalidRange],
    ] as const
    const batch = await ctx.tools.execute({
      agent, signal: new AbortController().signal,
      calls: cases.map(([args], index) => ({
        type: 'tool-call', name: 'office_read', id: ToolCallId(String(index)), arguments: JSON.stringify(args),
      })),
    })
    expect(batch.results.map(({ result }) => result)).toMatchObject(cases.map(([, reason]) => ({
      isError: true, content: [{ type: 'text', text: 'Error: invalid arguments: ' + reason }],
    })))
  })

  it.each(['before', 'after'])('reads Word through PTC with the provider mounted %s tool-fs', async (order) => {
    const directory = await mkdtemp(join(tmpdir(), 'qingclaw-word-ptc-'))
    const input = join(directory, 'sample.docx')
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      await rm(directory, { recursive: true, force: true })
    })
    await writeFile(input, letter)
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, tools: { mode: 'ptc' } })
    await ctx.plugin(OfficeRuntime)
    await ctx.plugin(AgentLoop, {})
    if (order === 'before') await ctx.plugin(Qingclaw)
    await ctx.plugin(ToolFs, { documentPreviews: order === 'after' })
    if (order === 'after') await ctx.plugin(Qingclaw)
    await ctx.plugin(SkillRegistry)
    await ctx.plugin(QingclawSkills)
    await ctx.plugin(ToolSkill)
    const adapter = new MockAdapter([
      toolCallResponse('inspect', 'run_code', { code: 'read:' + input, description: 'Read Word text' }),
      textResponse('Done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('word-ptc'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '只读 sample.docx 正文' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    const result = agent.session.snapshotEvents().findLast(e => e.type === 'tool/result')?.data.message
    expect(ctx.tools.getRegistration('read', agent)?.description).toContain('Read .docx and .doc directly')
    expect(JSON.stringify(result?.content)).toContain('Markdown')
    expect(JSON.stringify(result?.content)).toContain('正文')
    expect(ctx.tools.get('office_read', agent)).toBeUndefined()
  })

  it('refuses an unscoped read without a workspace', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Qingclaw)
    const batch = await ctx.tools.execute({
      signal: new AbortController().signal,
      calls: [{ type: 'tool-call', name: 'office_read', id: ToolCallId('outside'), arguments: '{"input":"draft.docx"}' }],
    })
    expect(batch.results[0]?.result).toMatchObject({
      isError: true, error: { message: 'Load the office skill in a session with workspace file access.' },
    })
  })

  it.each(['native', 'ptc'] as const)('shows office_read after skill load and withdraws it on disposal (%s)', async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), 'qingclaw-office-'))
    const input = join(directory, 'sample.docx')
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      await rm(directory, { recursive: true, force: true })
    })
    await writeFile(input, letter)
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, tools: { mode } })
    if (mode === 'ptc') await ctx.plugin(OfficeRuntime)
    await ctx.plugin(AgentLoop, {})
    await ctx.plugin(SkillRegistry)
    await ctx.plugin(QingclawSkills)
    await ctx.plugin(ToolSkill)
    await ctx.plugin(ToolDocument)
    const bundle = await ctx.plugin(Qingclaw)
    ctx.tools.guard(exec => exec.name === 'document_render' ? 'Rendering denied' : undefined)
    const adapter = new MockAdapter(mode === 'ptc' ? [
      toolCallResponse('office', 'run_code', { code: 'load', description: 'Load Office' }),
      toolCallResponse('read', 'run_code', { code: input, description: 'Read the header' }),
      textResponse('Done'),
    ] : [
      toolCallResponse('office', 'skill', { name: 'office' }),
      toolCallResponse('legacy', 'office_render', { input }),
      toolCallResponse('read', 'office_read', { input, start: 3, end: 3 }),
      textResponse('Done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await createTestAgent(ctx, brandString<SessionId>('office-preview'), { provider: 'mock', model: 'mock' })
    expect(ctx.tools.getRegistration('office_read', agent)).toBeUndefined()
    expect(ctx.tools.getRegistration('word_format', agent)).toBeUndefined()
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Read the header.' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    const initial = JSON.stringify(adapter.requests[0]?.messages)
    expect(initial).toContain('office')
    expect(initial).toContain('qingclaw-skill-creator')
    expect(initial).not.toContain('xlsx.md')
    expect(JSON.stringify(adapter.requests[1]?.messages)).toContain('xlsx.md')
    for (const tool of ['document_convert', 'document_recalculate', 'document_render', 'office_read', 'word_format']) {
      expect(ctx.tools.getRegistration(tool, agent), tool).toBeDefined()
    }
    if (mode === 'native') {
      expect(events.filter(e => e.type === 'tool/call').map(e => e.data.name)).toEqual(['skill', 'document_render', 'office_read'])
      expect(events.filter(e => e.type === 'tool/result')[1]?.data.message.content).toEqual([{ type: 'text', text: 'Error: Rendering denied' }])
    }
    const result = events.findLast(e => e.type === 'tool/result')?.data.message
    expect(result?.isError).toBe(false)
    expect(JSON.stringify(result?.content)).toContain('3 header1 Heading')
    expect(JSON.stringify(result?.content)).not.toContain('Signature')
    expect(await readFile(input)).toEqual(Buffer.from(letter))
    expect(ctx.tools.getRegistration('office_read', agent)).toBeDefined()
    expect(ctx.tools.getRegistration('word_format', agent)).toBeDefined()
    await bundle.dispose()
    expect(ctx.tools.getRegistration('office_read', agent)).toBeUndefined()
    expect(ctx.tools.getRegistration('word_format', agent)).toBeUndefined()
  })
})
