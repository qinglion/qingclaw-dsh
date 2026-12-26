/** Word previews through the actual file tool, both with uploads and ordinary workspace paths. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createTestAgent, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalAttachments from '@deepseek-ai/dsh-attachment-local'
import { createUserMessage, ToolCallId, type StreamChunk, type LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import { strToU8, zipSync } from 'fflate'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as QingClaw from '../src/index.ts'

class Vision extends MockAdapter {
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { ...await super.resolveModel(provider, model), inputModalities: ['text', 'image'] }
  }
}

function document(text: string, picture?: Uint8Array) {
  return zipSync({
    'word/document.xml': strToU8('<document><body><p><r><t>' + text + '</t></r>'
      + (picture ? '<blip r:embed="pic"/>' : '') + '</p></body></document>'),
    ...picture && {
      'word/_rels/document.xml.rels': strToU8('<Relationships><Relationship Id="pic" Target="media/test.png"/></Relationships>'),
      'word/media/test.png': picture,
    },
  })
}

async function harness(script: StreamChunk[][] = []) {
  const ctx = new Context()
  const dir = await mkdtemp(join(tmpdir(), 'qingclaw-read-'))
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { force: true, recursive: true })
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(LocalAttachments, { dshHome: dir })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(QingClaw)
  await ctx.plugin(ToolFs, { documentPreviews: true })
  const adapter = new Vision(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = await createTestAgent(ctx, SessionId('read-word'), { provider: 'mock', model: 'mock' }, { cwd: dir })
  const call = async (file: string, params: object = {}) => {
    const batch = await ctx.tools.execute({
      agent, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', name: 'read', id: ToolCallId('inspect'), arguments: JSON.stringify({ file_path: file, ...params }) }],
    })
    return batch.results[0]!.result
  }
  return { ctx, dir, agent, call, adapter }
}

const fixture = new URL('../../../llm/llm-qingclaw-account/tests/fixtures/local-ocr-text.png', import.meta.url)

it('reads Word without loading Office, reuses the preview and invalidates same-path replacements', async () => {
  const { ctx, dir, agent, call } = await harness()
  const file = join(dir, '诉状.docx')
  await writeFile(file, document('案件📝'.repeat(1800) + '终项A'))
  expect(ctx.tools.get('office_read', agent)).toBeUndefined()
  const ranges = vi.spyOn(ctx.fs, 'readByteRange')
  const first = await call(file, { limit: 2 })
  expect(first.isError, JSON.stringify(first.content).slice(0, 220)).toBe(false)
  expect(JSON.stringify(first.content)).toContain('Markdown')
  const count = ranges.mock.calls.length
  expect(count).toBeGreaterThan(0)
  const more = await call(file, { offset: 3 })
  expect(JSON.stringify(more.content)).toContain('终项A')
  expect(ranges).toHaveBeenCalledTimes(count)
  await writeFile(file, document('案件📝'.repeat(1800) + '终项B'))
  expect(JSON.stringify((await call(file)).content)).toContain('终项B')
  expect(ranges.mock.calls.length).toBeGreaterThan(count)
  expect((await call(file, { images: [1] })).isError).toBe(true)
  await writeFile(join(dir, 'file.txt'), 'plain')
  expect((await call('file.txt', { images: [1] })).isError).toBe(true)
  expect(JSON.stringify((await call('file.txt')).content)).toContain('plain')
})

it('recognizes an uploaded Word file before the first model call and reads its original path', async () => {
  const { ctx, agent, adapter } = await harness([textResponse('OK')])
  const attachment = await ctx.attachments.saveFile({ name: '证据.docx', data: document('原件正文不应全量注入') })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [
    { type: 'text', text: '看看附件' }, { type: 'file', attachment },
  ] }))
  await agent.whenIdle()
  const seen = JSON.stringify(adapter.requests[0]?.messages)
  expect(seen).toContain('Markdown 预览')
  expect(seen).toContain('证据.docx')
  expect(seen).not.toContain('原件正文不应全量注入')
})

it('keeps indexed pictures out of a text read, then returns only explicitly selected visual evidence', async () => {
  const { dir, call } = await harness()
  const path = join(dir, '收据.docx')
  await writeFile(path, document('一笔超过百万的付款记录，请详见下方的付款凭证。', await readFile(fixture)))
  const first = await call(path)
  expect(first.isError, JSON.stringify(first.content)).toBe(false)
  expect(JSON.stringify(first.content)).toContain('IMG-001')
  expect(first.content.some(block => block.type === 'image')).toBe(false)
  const image = await call(path, { images: [1], visual: true })
  expect(image.isError, JSON.stringify(image.content)).toBe(false)
  expect(image.content.filter(block => block.type === 'image')).toHaveLength(1)
  expect((await call(path, { images: [2] })).isError).toBe(true)
})

it('reads binary DOC in place with the local engine', async () => {
  const { call } = await harness()
  const file = new URL('../../../../apps/web/tests/fixtures/office/preview.doc', import.meta.url)
  const result = await call(fileURLToPath(file))
  expect(result.isError, JSON.stringify(result.content)).toBe(false)
  expect(JSON.stringify(result.content)).toContain('Office preview')
}, 30_000)

it.runIf(process.platform === 'darwin')('uses local OCR for a scan without a visual model call', async () => {
  const { dir, agent, adapter } = await harness([toolCallResponse('doc', 'read', { file_path: 'scan.docx' }), textResponse('OK')])
  await writeFile(join(dir, 'scan.docx'), document('', await readFile(fixture)))
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '读取扫描件并整理成 Word 格式' }] }))
  await agent.whenIdle()
  const result = agent.session.snapshotEvents().find(e => e.type === 'tool/result')
  expect(JSON.stringify(result?.data)).toContain('7316')
  expect(adapter.requests).toHaveLength(2)
}, 75_000)

it('reminds once about unread text and missing images even when the request ends with formatting', async () => {
  const { dir, agent, adapter } = await harness([
    toolCallResponse('start', 'read', { file_path: '材料.docx', limit: 1 }),
    textResponse('已审阅'), textResponse('原图缺失，继续核对正文。'),
  ])
  const file = join(dir, '材料.docx')
  await writeFile(file, zipSync({
    'word/document.xml': strToU8('<document><body><p><t>案卷正文及付款记录示例，金额需要核对图片</t><blip r:embed="missing"/></p></body></document>'),
  }))
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '全面核对所有截图后排版' }] }))
  await agent.whenIdle()
  expect(adapter.requests).toHaveLength(3)
  const last = JSON.stringify(adapter.requests.at(-1)?.messages)
  expect(last).toContain('未读行 2–2')
  expect(last).toContain('待复核 1 张')
})

it('does not send evidence pictures for a typography-only task even for image-only Word', async () => {
  const { dir, agent } = await harness([toolCallResponse('only', 'read', { file_path: 'cover.docx' }), textResponse('OK')])
  await writeFile(join(dir, 'cover.docx'), document('', await readFile(fixture)))
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '只改字体和行距' }] }))
  await agent.whenIdle()
  const result = agent.session.snapshotEvents().find(e => e.type === 'tool/result')
  expect(JSON.stringify(result?.data)).toContain('未读 1 张')
  expect(JSON.stringify(result?.data)).not.toContain('7316')
})

it('tracks a fully paged document without issuing a spurious follow-up', async () => {
  const { dir, agent, adapter } = await harness([
    toolCallResponse('first', 'read', { file_path: 'doc.docx', limit: 1 }),
    toolCallResponse('second', 'read', { file_path: 'doc.docx', offset: 2 }),
    textResponse('OK'),
  ])
  await writeFile(join(dir, 'doc.docx'), document('全部条款'))
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '通读全卷' }] }))
  await agent.whenIdle()
  expect(adapter.requests).toHaveLength(3)
  expect(JSON.stringify(agent.session.snapshotEvents())).not.toContain('Word 核对进度')
})

it('checks text without rendering Word copies, then permits an explicit page review and PDF export', async () => {
  const render = { input: '核对单-copy.docx' }
  const pdf = { input: '核对单.docx', format: 'pdf' }
  const { agent, adapter } = await harness([
    toolCallResponse('copy', 'document_render', render),
    toolCallResponse('pdf', 'document_convert', pdf),
    toolCallResponse('other', 'document_render', { input: '证据.pdf' }),
    textResponse('完成'),
    toolCallResponse('check', 'document_render', render),
    toolCallResponse('save', 'document_convert', pdf),
    textResponse('完成'),
  ])
  const calls: unknown[] = []
  for (const name of ['document_render', 'document_convert']) {
    agent.ctx.tools.register({
      name, description: 'Office',
      parameters: { type: 'object', properties: { input: { type: 'string' }, format: { type: 'string' } } },
      output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'done' }] },
      execute: (args) => {
        calls.push(args)
        return Promise.resolve('done')
      },
    })
  }
  const ask = async (text: string) => {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
  }
  await ask('根据材料.docx 制作核对单.docx，核对金额')
  expect(JSON.stringify(adapter.requests[1]?.messages)).toContain('用 read 回读 Word 原件')
  expect(calls).toEqual([{ input: '证据.pdf' }])
  await ask('请目检核对单.docx 排版并导出 PDF')
  expect(calls).toEqual([{ input: '证据.pdf' }, render, pdf])
})

it.each([
  ['请给 Word 调整字体和行距，检查排版', []],
  ['把附件整理为 Word，无需转 PDF 或截图', []],
  ['不要截图但导出 PDF', ['document_convert']],
  ['请查看第 1 页版式', ['document_render']],
  ['Check the layout of page 1. Do not export to PDF.', ['document_render']],
  ['核对 Word 内嵌图片和签章，不要逐页截图', []],
  ['根据 PDF 制作 Word 核对单', []],
  ['Word 只看正文，不允许渲染页面', []],
  ['请预览附件 PDF，然后用 Word 写一个摘要', []],
  ['帮我把 PDF 版的合同转成 Word', []],
  ['给 Word 做个截图', ['document_render']],
] as const)('separates page previews and exports for an illustrated document: %s', async (text, expected) => {
  const input = '材料.docx'
  const { agent, ctx } = await harness([
    toolCallResponse('render', 'document_render', { input }),
    toolCallResponse('convert', 'document_convert', { input, format: 'pdf' }),
    textResponse('完成'),
  ])
  const calls: string[] = []
  for (const name of ['document_render', 'document_convert']) {
    ctx.tools.register({
      name, description: 'Word',
      parameters: { type: 'object', properties: { input: { type: 'string' }, format: { type: 'string' } } },
      output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'done' }] },
      execute: () => {
        calls.push(name)
        return Promise.resolve('done')
      },
    })
  }
  const attachment = await ctx.attachments.saveFile({ name: input, data: document('合同文本', await readFile(fixture)) })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [
    { type: 'text', text }, { type: 'file', attachment },
  ] }))
  await agent.whenIdle()
  expect(calls).toEqual(expected)
})
