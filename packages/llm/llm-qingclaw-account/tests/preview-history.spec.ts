import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage, createToolResultMessage, createUserMessage,
  type ContentBlock, type RequestMessage, type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { projectWordPreviews } from '../src/preview-history.ts'

const source = { provider: 'deepseek-account', model: 'deepseek-flash' }
const page: ContentBlock = {
  type: 'image',
  attachment: {
    attachmentId: brandString<Extract<ContentBlock, { type: 'image' }>['attachment']['attachmentId']>(`sha256:${'1'.repeat(64)}`),
    mediaType: 'image/png', bytes: 15, width: 12, height: 10,
  },
}
const label: ContentBlock = { type: 'text', text: 'Page 1' }
const end = createAssistantMessage({ source, content: [label] })
const ask = createUserMessage({ source: { kind: 'user' }, content: [page] })

function render(id: string, name = 'document_render', args = '{"input":"brief.docx"}') {
  return { type: 'tool-call' as const, id: brandString<ToolCallId>(id), name, arguments: args }
}

function result(id: string, content: ContentBlock[] = [label, page], isError = false) {
  return createToolResultMessage({ callId: brandString<ToolCallId>(id), content, isError })
}

describe('QingClaw layout previews in the model request', () => {
  it.each(['office', 'document'])('recognizes only the exact temporary PDF returned by %s conversion', (prefix) => {
    const input = 'C:\\work\\文 书.docx'
    const pdf = 'C:\\cache\\temp 1\\文 书.pdf'
    const convert = render('c', prefix + '_convert', JSON.stringify({ input, format: 'pdf' }))
    const receipt = { type: 'text' as const, text: 'Converted ' + input + ' to pdf (1200 bytes, 2 pages): ' + pdf
      + '\nCopy this temporary file to its destination with the shell now.' }
    const preview = render('r', prefix + '_render', JSON.stringify({ input: pdf }))
    const original = render('o', prefix + '_render', JSON.stringify({ input: 'C:\\work\\文 书.pdf' }))
    const history = [
      createAssistantMessage({ source, content: [convert] }), result('c', [receipt]),
      createAssistantMessage({ source, content: [preview, original] }), result('r'), result('o'),
    ]
    expect(projectWordPreviews(history)).toBe(history)
    const done = [...history, end, ask]
    const projected = projectWordPreviews(done)
    expect(projected[3]?.content).toEqual([label, { ...page, offloaded: true }])
    expect(projected[4]).toBe(done[4])
    expect(projected[6]).toBe(ask)
    expect(projectWordPreviews(projected)).toBe(projected)
    for (const response of [
      result('c', [receipt], true), result('c', [page]), result('c', [label]),
      result('c', [{ ...receipt, text: receipt.text.split('\n')[0] ?? '' }]),
      result('c', [{ ...receipt, text: receipt.text.replace(input, 'other.docx') }]),
    ]) {
      const uncertain = done.with(1, response)
      expect(projectWordPreviews(uncertain)).toBe(uncertain)
    }
  })

  it('does not infer conversion from a matching folder, an unrelated format or a failed call', () => {
    for (const args of [{ input: 'a.docx' }, { input: 'a.docx', format: 'txt' }, { input: 'a.xlsx', format: 'pdf' }]) {
      const call = render('c', 'document_convert', JSON.stringify(args))
      const messages = [
        createAssistantMessage({ source, content: [call] }),
        result('c', [{ type: 'text', text: 'Converted ' + args.input + ' to pdf (8 bytes): /office-kit/outputs/a.pdf\nCopy this temporary file now.' }]),
        createAssistantMessage({ source, content: [render('r', 'office_render', '{"input":"/office-kit/outputs/a.pdf"}')] }),
        result('r'), end,
      ]
      expect(projectWordPreviews(messages)).toBe(messages)
    }
  })

  it('keeps the current batch through retries, then projects only the completed Word previews', () => {
    const call = createAssistantMessage({ source, content: [
      render('a'), render('b', 'office_render', '{"input":"说明.DOCX"}'), render('c', 'document_render', '{"input":"original.pdf"}'),
    ] })
    const messages: RequestMessage[] = [ask, call, result('a', [label, page, page]), result('b'), result('c')]
    expect(projectWordPreviews(messages)).toBe(messages)
    const next = createAssistantMessage({ source, content: [render('a')] })
    const history = [...messages, next, result('a')]
    const projected = projectWordPreviews(history)
    const handle = { ...page, offloaded: true }
    expect(projected[2]?.content).toEqual([label, handle, handle])
    expect(projected[3]?.content).toEqual([label, handle])
    for (const i of [0, 1, 4, 5, 6]) expect(projected[i]).toBe(history[i])
    expect(messages[2]?.content).toEqual([label, page, page])
    expect(projectWordPreviews(projected)).toBe(projected)
  })

  it('leaves unknown, mismatched, failed, already projected and non-image calls alone', () => {
    const call = createAssistantMessage({ source, content: [
      render('a', 'read_image'), render('b', 'document_render', '{'), render('c'), render('d'), render('e'),
      render('f', 'office_render', 'null'), render('g', 'document_render', '{"input":false}'), render('h'),
    ] })
    const history = [ask, call, result('a'), result('b'), result('c', [page], true), result('d', [label]),
      result('e', [{ ...page, offloaded: true }]), result('f'), result('g'), result('missing'), end, result('h'), end]
    expect(projectWordPreviews(history)).toBe(history)
    expect(projectWordPreviews([])).toEqual([])
  })
})
