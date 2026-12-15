import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  createAssistantMessage, createToolResultMessage, createUserMessage, offloadedImageText, ToolCallId,
  type ContentBlock, type ImageBlock, type RequestMessage,
} from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import FsLocal from '../../../fs/fs-local/src/index.ts'
import LocalAttachments from '../../../attachment/attachment-local/src/index.ts'

const source = { provider: 'deepseek-account', model: 'deepseek-flash' }
const label = { type: 'text' as const, text: 'Page 1' }
const end = createAssistantMessage({ source, content: [label] })

function render(id: string, name = 'document_render', args = '{"input":"brief.docx"}') {
  return { type: 'tool-call' as const, id: ToolCallId(id), name, arguments: args }
}

function result(id: string, content: ContentBlock[], isError = false) {
  return createToolResultMessage({ callId: ToolCallId(id), content, isError })
}

async function setup() {
  const ctx = new Context()
  const home = await mkdtemp(join(tmpdir(), 'qingclaw-history-'))
  onTestFinished(async () => {
    vi.restoreAllMocks()
    await ctx.fiber.dispose()
    await rm(home, { recursive: true, force: true })
  })
  await ctx.plugin(LocalAttachments, { dshHome: home })
  const attachment = await ctx.attachments.saveImage({
    data: await readFile(new URL('../../llm-deepseek/tests/fixtures/red.png', import.meta.url)), mediaType: 'image/png',
  })
  const page: ImageBlock = { type: 'image', attachment }
  const ask = createUserMessage({ source: { kind: 'user' }, content: [page] })
  return { ctx, page, ask }
}

describe('document previews in model requests', () => {
  it('keeps the whole active batch through retries and only replaces reviewed renders with accessible handles', async () => {
    const { ctx, page, ask } = await setup()
    await ctx.plugin(FsLocal)
    const files = ['a.doc', 'b.DOCX', 'c.odt', 'd.xls', 'e.xlsx', 'f.ods', 'g.ppt', 'h.pptx', 'i.odp', '卷 宗.pdf']
    const calls = files.map((input, i) => render(String(i), i % 2 === 0 ? 'document_render' : 'office_render', JSON.stringify({ input })))
    const messages: RequestMessage[] = [
      ask, createAssistantMessage({ source, content: calls }), ...calls.map(call => result(call.id, [label, page, page])),
    ]
    for (const pending of [messages, [...messages, ask], [...messages, createAssistantMessage({ source, content: [] })]]) {
      expect(PiAiAdapter.projectDocumentPreviews(ctx, pending)).toBe(pending)
    }
    const next = createAssistantMessage({ source, content: [render('0')] })
    const history = [...messages, next, result('0', [label, page])]
    const projected = PiAiAdapter.projectDocumentPreviews(ctx, history)
    const path = ctx.attachments.imageHostPath(page.attachment)
    if (!path) throw new Error('Fixture attachment missing')
    for (let i = 2; i < messages.length; ++i) {
      const handle = { type: 'text', text: offloadedImageText(page.attachment, { readonlyPath: path }) }
      expect(projected[i]).toEqual({ ...messages[i], content: [label, handle, handle] })
      expect(messages[i]?.content).toEqual([label, page, page])
    }
    for (const i of [0, 1, messages.length, messages.length + 1]) expect(projected[i]).toBe(history[i])
    expect(PiAiAdapter.projectDocumentPreviews(ctx, projected)).toBe(projected)
  })

  it('keeps pixels when the host cannot provide a readable execution-world path', async () => {
    const { ctx, page } = await setup()
    const history = [createAssistantMessage({ source, content: [render('a')] }), result('a', [page]), end]
    expect(PiAiAdapter.projectDocumentPreviews(ctx, history)).toBe(history)
    await ctx.plugin(FsLocal)
    vi.spyOn(ctx.fs, 'processPathFromHostPath').mockReturnValueOnce(undefined)
    expect(PiAiAdapter.projectDocumentPreviews(ctx, history)).toBe(history)
    vi.spyOn(ctx.attachments, 'imageHostPath').mockReturnValueOnce(undefined)
    expect(PiAiAdapter.projectDocumentPreviews(ctx, history)).toBe(history)
  })

  it('leaves user uploads, re-reads, unknown, mismatched, failed and already offloaded results alone', async () => {
    const { ctx, page, ask } = await setup()
    await ctx.plugin(FsLocal)
    const call = createAssistantMessage({ source, content: [
      render('a', 'read_image'), render('b', 'document_render', '{'), render('c'), render('d'), render('e'),
      render('f', 'office_render', 'null'), render('g', 'document_render', '{"input":false}'), render('h'),
      render('i', 'document_render', '{"input":"invoice.png"}'), render('j', 'document_convert'),
      render('k'), render('k', 'screenshot'), render('l'),
    ] })
    const history = [ask, call, result('a', [page]), result('b', [page]), result('c', [page], true), result('d', [label]),
      result('e', [{ ...page, offloaded: true }]), result('f', [page]), result('g', [page]), result('missing', [page]),
      result('i', [page]), result('j', [page]), result('k', [page]),
      { ...result('unrelated', [page]), toolCallId: ToolCallId('l') }, end, result('h', [page]), end]
    expect(PiAiAdapter.projectDocumentPreviews(ctx, history)).toBe(history)
    expect(PiAiAdapter.projectDocumentPreviews(ctx, [])).toEqual([])
  })
})
