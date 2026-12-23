import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  createAssistantMessage, createToolResultMessage, createUserMessage, offloadedImageText, ToolCallId,
  type ContentBlock, type ImageBlock, type RequestMessage,
} from '@deepseek-ai/dsh-llm'
import FsLocal from '@deepseek-ai/dsh-fs-local'
import LocalAttachments from '@deepseek-ai/dsh-attachment-local'
import { documentRenderResults, projectDocumentPreviews, reviewedImageLimits } from '../src/index.ts'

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
  it('sends selected Word pictures through Converse once without replacing the user upload or an OCR result', async () => {
    const { ctx, page, ask } = await setup()
    await ctx.plugin(FsLocal)
    const calls = [
      render('visual', 'read', '{"file_path":"证据.DOCX","images":[1],"visual":true}'),
      render('ocr', 'read', '{"file_path":"证据.DOCX","images":[1]}'),
      render('other', 'read', '{"file_path":"note.txt","images":[1],"visual":true}'),
    ]
    const [selected, ocr, other] = calls.map(call => result(call.id, [label, page]))
    const active = [ask, createAssistantMessage({ source, content: calls }), selected!, ocr!, other!]
    expect([...documentRenderResults(active)]).toEqual([selected])
    expect(projectDocumentPreviews(ctx, active)).toBe(active)
    const later = projectDocumentPreviews(ctx, [...active, end])
    expect(later[2]?.content.some(block => block.type === 'image')).toBe(false)
    expect(later[0]).toBe(ask)
    expect(later[3]).toBe(ocr)
    expect(later[4]).toBe(other)
  })

  it('keeps the whole active batch through retries and only replaces reviewed renders with accessible handles', async () => {
    const { ctx, page, ask } = await setup()
    await ctx.plugin(FsLocal)
    const files = ['a.doc', 'b.DOCX', 'c.odt', 'd.xls', 'e.xlsx', 'f.ods', 'g.ppt', 'h.pptx', 'i.odp', '卷 宗.pdf']
    const calls = files.map((input, i) => render(String(i), i % 2 === 0 ? 'document_render' : 'office_render', JSON.stringify({ input })))
    const messages: RequestMessage[] = [
      ask, createAssistantMessage({ source, content: calls }), ...calls.map(call => result(call.id, [label, page, page])),
    ]
    for (const pending of [messages, [...messages, ask], [...messages, createAssistantMessage({ source, content: [] })]]) {
      expect(projectDocumentPreviews(ctx, pending)).toBe(pending)
    }
    const next = createAssistantMessage({ source, content: [render('0')] })
    const history = [...messages, next, result('0', [label, page])]
    const projected = projectDocumentPreviews(ctx, history)
    const path = ctx.attachments.imageHostPath(page.attachment)
    if (!path) throw new Error('Fixture attachment missing')
    for (let i = 2; i < messages.length; ++i) {
      const handle = { type: 'text', text: offloadedImageText(page.attachment, { readonlyPath: path }) }
      expect(projected[i]).toEqual({ ...messages[i], content: [label, handle, handle] })
      expect(messages[i]?.content).toEqual([label, page, page])
    }
    for (const i of [0, 1, messages.length, messages.length + 1]) expect(projected[i]).toBe(history[i])
    expect(projectDocumentPreviews(ctx, projected)).toBe(projected)
  })

  it('resolves the same reviewed page in each caller’s own attachment store', async () => {
    const first = await setup()
    const second = await setup()
    const page = first.page
    const rendered = result('shared', [page])
    const messages = [createAssistantMessage({ source, content: [render('shared')] }), rendered, end]
    expect(documentRenderResults(messages).has(rendered)).toBe(true)
    const firstPath = first.ctx.attachments.imageHostPath(page.attachment)
    const secondPath = second.ctx.attachments.imageHostPath(page.attachment)
    expect(firstPath).not.toBe(secondPath)
    await first.ctx.plugin(FsLocal)
    await second.ctx.plugin(FsLocal)
    for (const [ctx, readonlyPath] of [[first.ctx, firstPath], [second.ctx, secondPath], [first.ctx, firstPath]] as const) {
      if (!readonlyPath) throw new Error('Fixture attachment missing')
      expect(projectDocumentPreviews(ctx, messages)[1]?.content).toEqual([
        { type: 'text', text: offloadedImageText(page.attachment, { readonlyPath }) },
      ])
    }
    expect(rendered.content).toEqual([page])
  })

  it('keeps pixels when the host cannot provide a readable execution-world path', async () => {
    const { ctx, page } = await setup()
    const history = [createAssistantMessage({ source, content: [render('a')] }), result('a', [page]), end]
    expect(projectDocumentPreviews(ctx, history)).toBe(history)
    await ctx.plugin(FsLocal)
    vi.spyOn(ctx.fs, 'processPathFromHostPath').mockReturnValueOnce(undefined)
    expect(projectDocumentPreviews(ctx, history)).toBe(history)
    vi.spyOn(ctx.attachments, 'imageHostPath').mockReturnValueOnce(undefined)
    expect(projectDocumentPreviews(ctx, history)).toBe(history)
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
    expect(projectDocumentPreviews(ctx, history)).toBe(history)
    expect(projectDocumentPreviews(ctx, [])).toEqual([])
  })
})

const readTools = [{ name: 'read_image', description: 'Read image', parameters: { type: 'object' } }]
function imageRead(id: string, file: string, name = 'read_image') {
  return render(id, name, JSON.stringify({ file_path: file }))
}
function imagePath(path: string) {
  return { type: 'text' as const, text: `<path>${path}</path>\n<type>image</type>\n<content>\nimage/png\n</content>` }
}

describe('temporary native image reads', () => {
  it('keeps a pending batch and user uploads, then points to readable normalized bytes even after the source has gone', async () => {
    const { ctx, ask, page } = await setup()
    await ctx.plugin(FsLocal)
    const paths = [
      ['/tmp/crop 1.png', '/private/tmp/crop 1.png'],
      ['/private/var/folders/jn/abc/T/s.png', '/var/folders/jn/abc/T/s.png'],
      ['C:\\Users\\me\\AppData\\Local\\Temp\\shot.png', 'c:/users/me/AppData/Local/Temp/shot.png'],
      ['D:/Windows/Temp/a/签字.png', 'D:\\Windows\\Temp\\a\\签字.png'],
    ] as const
    const pending = [ask, createAssistantMessage({ source, content: paths.map(([file], i) => imageRead(String(i), file)) }),
      ...paths.map(([, path], i) => result(String(i), [imagePath(path), page]))]
    const blank = createAssistantMessage({ source, content: [{ type: 'text', text: '  ' }] })
    for (const messages of [pending, [...pending, ask, blank], [...pending, createAssistantMessage({ source, content: [] })]]) {
      expect(projectDocumentPreviews(ctx, messages, readTools)).toBe(messages)
    }
    const reviewed = [...pending, end]
    expect(projectDocumentPreviews(ctx, reviewed)).toBe(reviewed)
    expect(documentRenderResults(reviewed).size).toBe(0)
    const projected = projectDocumentPreviews(ctx, reviewed, readTools)
    expect(projected[0]).toBe(ask)
    const path = ctx.attachments.imageHostPath(page.attachment)
    if (!path) throw new Error('Missing attachment path')
    expect(await readFile(path)).toEqual(await readFile(new URL('../../llm-deepseek/tests/fixtures/red.png', import.meta.url)))
    for (let i = 2; i < pending.length; ++i) {
      expect(projected[i]?.content[0]).toBe(pending[i]?.content[0])
      const handle = projected[i]?.content[1]
      expect(handle?.type === 'text' && handle.text).toContain(JSON.stringify(path))
      expect(pending[i]?.content[1]).toEqual(page)
    }
    expect(projectDocumentPreviews(ctx, projected, readTools)).toBe(projected)
  })

  it('refuses ambiguous or mismatched reads and never generalizes to other tools', async () => {
    const { ctx, page } = await setup()
    await ctx.plugin(FsLocal)
    const temp = '/tmp/shot.png'
    const invalid = [
      '/tmp2/shot.png', 'tmp/shot.png', '/case/tmp/shot.png', '/tmp/../case/shot.png', '/tmp/a/./shot.png',
      '/tmp/shot.png\n<type>', '/tmp/shot.png\0', 'C:\\Temp\\shot.png', 'C:/Users/me/AppData/Local/Temp/../case/a.png',
      'C:/Users/me/Downloads/case.png', 'file:///tmp/shot.png', '/Users/me/Desktop/proof.png',
    ]
    const calls = invalid.map((file, i) => imageRead(String(i), file))
    const entries = invalid.map((file, i) => result(String(i), [imagePath(file), page]))
    for (const name of ['screenshot', 'cua_run_code', 'run_code', 'read', 'read_image_preview']) {
      calls.push(imageRead(name, temp, name))
      entries.push(result(name, [imagePath(temp), page]))
    }
    const usual = [imagePath(temp), page]
    for (const [i, content] of [[imagePath('/case/original.png'), page], [imagePath('/tmp/other.png'), page],
      [label, page], [page], [page, page], [label, label], [...usual, page],
      [imagePath(temp), { ...page, offloaded: true as const }]].entries()) {
      const id = 'bad' + String(i)
      calls.push(imageRead(id, temp))
      entries.push(result(id, content))
    }
    calls.push(render('partial', 'read_image', '{'), render('missing', 'read_image', '{}'), imageRead('error', temp),
      imageRead('duplicate', temp), imageRead('duplicate', temp), imageRead('mixed', temp))
    entries.push(result('partial', usual), result('missing', usual), result('error', usual, true), result('duplicate', usual),
      { ...result('wrong', usual), toolCallId: ToolCallId('mixed') })
    const messages = [createAssistantMessage({ source, content: calls }), ...entries, end]
    expect(projectDocumentPreviews(ctx, messages, readTools)).toBe(messages)
  })

  it('preserves two evidence images among 48 reads and gives an explicit reread its own active pixels', async () => {
    const { ctx, page } = await setup()
    await ctx.plugin(FsLocal)
    const messages: RequestMessage[] = []
    for (let i = 0; i < 48; i++) {
      const path = (i < 2 ? '/case/' : '/tmp/') + String(i) + '.png'
      messages.push(createAssistantMessage({ source, content: [imageRead(String(i), path)] }),
        result(String(i), [imagePath(path), page]))
    }
    messages.push(end)
    const count = (items: RequestMessage[]) => items.flatMap(m => m.content).filter(b => b.type === 'image').length
    const project = () => projectDocumentPreviews(ctx, messages, readTools)
    expect(count(project())).toBe(2)
    const path = '/tmp/47.png'
    messages.push(createAssistantMessage({ source, content: [imageRead('47', path)] }), result('47', [imagePath(path), page]))
    expect(count(project())).toBe(3)
    expect(project().at(-1)).toBe(messages.at(-1))
    expect(count(messages)).toBe(49)
  })
})

describe('reviewed file reads on opt-in routes', () => {
  it('groups only matched reads and keeps the newest batch, pending comparisons and all user images', async () => {
    const { ctx, ask, page } = await setup()
    await ctx.plugin(FsLocal)
    const messages: RequestMessage[] = [ask]
    const add = (id: string, file: string, reported = file) => {
      messages.push(createAssistantMessage({ source, content: [imageRead(id, file)] }), result(id, [imagePath(reported), page]))
    }
    add('relative', 'pages/1.jpg')
    add('traversal', '/documents/../outside.jpg')
    add('mismatch', '/work/page.png', '/work/other.png')
    add('first', 'D:\\材料\\1.jpg')
    add('second', '/home/user/doc/2.jpg')
    add('third', '/home/user/doc/3.jpg')
    messages.push(end)
    expect(projectDocumentPreviews(ctx, messages, readTools, 2)).toBe(messages)
    add('fourth', 'D:/材料/4.jpg')
    expect(projectDocumentPreviews(ctx, messages, readTools, 2)).toBe(messages)
    messages.push(end)
    const batch = ['x', 'y', 'z'].map(id => imageRead(id, '/work/' + id))
    messages.push(createAssistantMessage({ source, content: batch }),
      ...batch.map(call => result(call.id, [imagePath('/work/' + call.id), page])))
    expect(projectDocumentPreviews(ctx, messages, readTools)).toBe(messages)
    expect(projectDocumentPreviews(ctx, messages, undefined, 2)).toBe(messages)
    const projected = projectDocumentPreviews(ctx, messages, readTools, 2)
    expect(projected.flatMap((message, i) => message !== messages[i] && message.role === 'tool' ? [message.toolCallId] : []))
      .toEqual(['first', 'second'])
    expect(projected[0]).toBe(ask)
    expect(projectDocumentPreviews(ctx, projected, readTools, 2)).toBe(projected)
    const followUp = (text: string) => [...messages, end, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })]
    for (const text of ['继续看第一张', 'Compare them.', '第一张卡片是什么颜色？', 'Continue with page 1.']) {
      const question = followUp(text)
      expect(projectDocumentPreviews(ctx, question, readTools, 2)).toBe(question)
    }
    const retry = [...followUp('Compare them.'), createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] })]
    expect(projectDocumentPreviews(ctx, retry, readTools, 2)).toBe(retry)
    const resumed = [...retry, createAssistantMessage({ source, content: [imageRead('new', '/work/new.jpg')] }),
      result('new', [imagePath('/work/new.jpg'), page])]
    const next = projectDocumentPreviews(ctx, resumed, readTools, 2)
    expect(next[8]?.content[1]?.type).toBe('text')
    expect(next.at(-1)).toBe(resumed.at(-1))
    for (const text of ['继续', ' 继续。', 'Continue!']) {
      const resume = followUp(text)
      expect(projectDocumentPreviews(ctx, resume, readTools, 2)[8]?.content[1]?.type).toBe('text')
    }
    const handle = projected[8]?.content[1]
    const path = ctx.attachments.imageHostPath(page.attachment)
    if (!path || handle?.type !== 'text') throw new Error('Expected a readable local attachment')
    expect(handle.text).toContain(JSON.stringify(path))
    expect(await readFile(path)).toEqual(await readFile(new URL('../../llm-deepseek/tests/fixtures/red.png', import.meta.url)))
    vi.spyOn(ctx.fs, 'processPathFromHostPath').mockReturnValue(undefined)
    expect(projectDocumentPreviews(ctx, messages, readTools, 2)).toBe(messages)
  })
})

describe('upload recovery of reviewed image reads', () => {
  it('keeps a visual preview only for a recoverable reviewed file on a retry or standalone continuation', async () => {
    const { ctx, ask, page } = await setup()
    await ctx.plugin(FsLocal)
    const file = 'D:\\work\\page.png'
    const read = createAssistantMessage({ source, content: [imageRead('a', file)] })
    const seen = [read, result('a', [imagePath(file), page]), end]
    const follow = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const limits = (messages: RequestMessage[], retry = true, bytes = 1) =>
      reviewedImageLimits(ctx, messages, readTools, retry, bytes)
    const ids = new Map([[page.attachment.attachmentId, 1]])
    expect(limits(seen)).toEqual(ids)
    expect(limits(seen, false)).toBeUndefined()
    expect(limits([...seen, follow('Which page?')], false)).toBeUndefined()
    expect(limits([...seen, follow('Which page?'), follow('继续。')], false)).toEqual(ids)
    expect(limits([...seen, follow('Continue!')], false)).toEqual(ids)
    expect(limits([...seen, follow('继续分析第二页')], false)).toBeUndefined()
    expect(limits(seen, true, page.attachment.bytes)).toBeUndefined()
    const ordinary = [...seen, follow('换个角度分析')]
    expect(reviewedImageLimits(ctx, ordinary, readTools, false, 1, seen[1]!.id)).toEqual(ids)
    expect(reviewedImageLimits(ctx, ordinary, readTools, false, 1, ask.id)).toBeUndefined()
    expect(reviewedImageLimits(ctx, [...ordinary, ask], readTools, false, 1, seen[1]!.id)).toBeUndefined()
    expect(reviewedImageLimits(ctx, ordinary, [], false, 1, seen[1]!.id)).toBeUndefined()
    expect(limits(seen, true, 0)).toBeUndefined()
    expect(limits([read, result('a', [imagePath(file), page])])).toBeUndefined()
    expect(limits([read, result('a', [imagePath('/other'), page]), end])).toBeUndefined()
    expect(limits([read, result('a', [imagePath(file), page], true), end])).toBeUndefined()
    expect(limits([ask, ...seen])).toBeUndefined()
    expect(limits([...seen, ask])).toBeUndefined()
    expect(limits([...seen, read, result('a', [imagePath(file), page])])).toBeUndefined()
    expect(reviewedImageLimits(ctx, seen, [], true, 1)).toBeUndefined()
    expect(reviewedImageLimits(ctx, seen, [{ ...readTools[0]!, deferLoading: true }], true, 1)).toBeUndefined()
    vi.spyOn(ctx.attachments, 'imageHostPath').mockReturnValue(undefined)
    expect(limits(seen)).toBeUndefined()
  })
})
