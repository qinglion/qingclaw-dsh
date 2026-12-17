/** Batch formatting through the normal tool pipeline, session policy and workspace filesystem. */
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as SkillOffice from '@deepseek-ai/dsh-skill-office'
import * as ToolDocument from '@deepseek-ai/dsh-tool-document'
import * as ToolSkill from '@deepseek-ai/dsh-tool-skill'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as Qingclaw from '../src/index.ts'

const source = zipSync({
  '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
  '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="word/document.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"/></Relationships>'),
  'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + '<w:p><w:r><w:t>标题</w:t></w:r></w:p><w:p><w:r><w:t>条款一</w:t></w:r></w:p>'
    + '<w:sectPr><w:pgMar w:top="1440" w:left="1440"/></w:sectPr></w:body></w:document>'),
})
const name = 'word_format'
const input = '原稿.docx'
const output = '排版后.docx'
const rules = [{ sizePt: 12, font: '宋体' }, { start: 1, end: 1, sizePt: 16, align: 'center', bold: true }]
const args = { input, output, rules, marginsMm: { top: 25.4 } }

async function setup() {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'qingclaw-format-')))
  const cwd = join(folder, 'workspace')
  await mkdir(cwd)
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(folder, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const loop = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(SkillOffice)
  await ctx.plugin(ToolSkill)
  await ctx.plugin(ToolDocument)
  const bundle = await ctx.plugin(Qingclaw)
  const adapter = new MockAdapter([toolCallResponse('office', 'skill', { name: 'office' }), textResponse('Ready'),
    toolCallResponse('batch', name, args), textResponse('Done')])
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = await loop.create(brandString<SessionId>('format'), { provider: 'mock', model: 'mock' }, { cwd })
  const run = async (text: string) => {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
  }
  const call = async (params: object, scoped = true) => {
    const batch = await ctx.tools.execute({
      ...scoped && { agent }, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', name, id: ToolCallId('format'), arguments: JSON.stringify(params) }],
    })
    return batch.results[0]!.result
  }
  await writeFile(join(cwd, input), source)
  expect(ctx.tools.get(name, agent)).toBeUndefined()
  await run('Load Office.')
  expect(ctx.tools.get(name, agent)).toBeDefined()
  return { ctx, folder, cwd, adapter, bundle, agent, call, run }
}

it('offers one local formatting call after loading Office and feeds the saved file receipt to the next step', async () => {
  const { ctx, cwd, adapter, agent, bundle, run } = await setup()
  expect(ctx.tools.get(name, agent)?.presentCall?.(args)).toMatchObject({ kind: 'edit', locations: [{ path: output }] })
  await run('Format the title and body. Keep the original.')
  expect(adapter.requests[0]?.tools?.map(tool => tool.name)).not.toContain(name)
  expect(adapter.requests[1]?.tools?.map(tool => tool.name)).toContain(name)
  const events = agent.session.snapshotEvents()
  expect(events.filter(e => e.type === 'tool/call').map(e => e.data.name)).toEqual(['skill', name])
  const result = events.findLast(e => e.type === 'tool/result')?.data.message
  expect(result?.isError).toBe(false)
  const content = result?.content[0]
  const receipt: unknown = JSON.parse(content?.type === 'text' ? content.text : '{}')
  const copy = await readFile(join(cwd, output))
  expect(receipt).toEqual({ output: join(cwd, output), paragraphs: 2, runs: 2, sections: 1, bytes: copy.length })
  const history = JSON.stringify(adapter.requests.at(-1)?.messages)
  expect(history).toContain(output)
  expect(history).toContain('Markdown 预览')
  expect(history).toContain('正文 5 字，图片 0 张')
  const xml = strFromU8(unzipSync(copy)['word/document.xml']!)
  for (const part of ['标题', '条款一', '宋体', 'w:val="32"', 'w:val="24"', 'center']) expect(xml).toContain(part)
  expect(await readFile(join(cwd, input))).toEqual(Buffer.from(source))
  await bundle.dispose()
  expect(ctx.tools.get(name, agent)).toBeUndefined()
})

it('rejects invalid selections, unsupported formats, malformed formatting and unscoped writes', async () => {
  const { cwd, call } = await setup()
  for (const params of [
    { ...args, output: 'copy.doc' }, { ...args, input: 'source.pdf' }, { ...args, author: 'x' },
    { input, output }, { ...args, marginsMm: {} }, { ...args, marginsMm: { top: -1 } },
    ...[{ start: 2, end: 1, bold: false }, { start: 0, bold: true }, { start: 3, bold: true },
      { styleId: 'missing', bold: true }, { styleId: ' ', sizePt: 10 }, { font: 'bad\u0000font' },
      { font: 'a'.repeat(129) }, { font: '' }, { end: 2 }, { sizePt: 12.25 }, { sizePt: 0 },
      { sizePt: 300 }, { lineSpacing: 0.1 }, { beforePt: -5 }, { afterPt: 1001 }, { firstLineChars: -1 },
      { bold: 'yes' }, { unsupported: 42 }, { align: 'random' }].map(rule => ({ input, output, rules: [rule] })),
    { input, output, rules: Array.from({ length: 33 }, () => ({ bold: true })) },
  ]) expect((await call(params)).isError, JSON.stringify(params)).toBe(true)
  expect((await call(args, false)).isError).toBe(true)
  expect(await readdir(cwd)).toEqual([input])
})

it('refuses to overwrite or escape even through an alias and creates a contested output just once', async () => {
  const { cwd, folder, call } = await setup()
  await symlink(folder, join(cwd, 'outside'), 'junction')
  for (const path of [input, './' + input, '../escape.docx', 'outside/escape.docx']) {
    expect((await call({ ...args, output: path })).isError).toBe(true)
  }
  const results = await Promise.all([call(args), call(args)])
  expect(results.filter(result => !result.isError)).toHaveLength(1)
  const saved = await readFile(join(cwd, output))
  expect((await call({ input, output, rules: [{ bold: false }] })).isError).toBe(true)
  expect(await readFile(join(cwd, output))).toEqual(saved)
  expect(await readFile(join(cwd, input))).toEqual(Buffer.from(source))
  expect(await readdir(folder)).toEqual(['workspace'])
})

it('abandons the copy if the source changes during a range read', async () => {
  const { ctx, cwd, call } = await setup()
  const read = ctx.fs.readByteRange.bind(ctx.fs)
  const replacement = Buffer.concat([source, Buffer.from('changed')])
  vi.spyOn(ctx.fs, 'readByteRange').mockImplementationOnce(async (...params) => {
    const block = await read(...params)
    await writeFile(join(cwd, input), replacement)
    return block
  })
  expect((await call(args)).isError).toBe(true)
  expect(await readdir(cwd)).toEqual([input])
  expect(await readFile(join(cwd, input))).toEqual(replacement)
})

it('honors plan mode, read-only policy and tool restrictions before writing', async () => {
  const { ctx, agent, cwd, call } = await setup()
  let state = { active: true, pending: false }
  const plan: Pick<Context['planMode'], 'get'> = { get: () => state }
  ctx.provide('planMode', plan as Context['planMode'])
  expect((await call(args)).isError).toBe(true)
  state = { active: false, pending: true }
  expect((await call(args)).isError).toBe(true)
  state = { active: false, pending: false }
  const sandbox = vi.spyOn(ctx.fs, 'sandboxMode', 'get').mockReturnValue('workspace-write')
  expect((await call(args)).isError).toBe(true)
  sandbox.mockRestore()
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'read-only' }) } as Context['sandboxPolicy'])
  expect((await call(args)).isError).toBe(true)
  agent.ctx.tools.restrict({ deny: ['document_render'] })
  expect((await call(args)).isError).toBe(true)
  expect(await readdir(cwd)).toEqual([input])
})
