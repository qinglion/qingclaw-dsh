/** Request-only reduction of repeated, fully available tool outputs. */
import { Buffer } from 'node:buffer'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage, createToolResultMessage, createUserMessage, type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { projectRepeatedReads } from '../src/repeated-reads.ts'

const text = 'a'.repeat(2048)
const source = { provider: 'deepseek-account', model: 'deepseek-flash' }
function call(id: string, value = text, name = 'read', args = '{}', isError = false) {
  const callId = brandString<ToolCallId>(id)
  return [
    createAssistantMessage({ source, content: [{ type: 'tool-call', name, arguments: args, id: callId }] }),
    createToolResultMessage({ callId, isError, content: [{ type: 'text', text: value }] }),
  ] as const
}
const definitions = (...names: string[]) => names.map(name => ({ name, description: name, parameters: {} }))
const tools = definitions('read', 'parse_document', 'web_fetch', 'web_search', 'glob', 'grep')
const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read the document.' }] })

describe('QingClaw repeated reads', () => {
  it.each(tools)('keeps every call and the first full $name result in each user request', ({ name }) => {
    const first = call('one', text, name)
    const next = call('two', text, name)
    const again = call('three', text, name)
    const log = [user, ...first, ...next, user, ...again]
    const projected = projectRepeatedReads(log, log, tools)
    expect(projected).toHaveLength(log.length)
    expect(projected[4]).toEqual({ ...next[1], content: [{ type: 'text', text: '[' + name + ' returned identical text 2 times. See tool call one.]' }] })
    for (const i of [0, 1, 2, 3, 5, 6, 7]) expect(projected[i]).toBe(log[i])
    expect(log[4]!.content).toEqual([{ type: 'text', text }])
  })

  it('keeps new versions and intermediate failures in full, even if a previous value returns', () => {
    const messages = [
      ...call('one'), ...call('two', text + '!'), ...call('three'), ...call('four', text, 'read', '{}', true), ...call('five'),
    ]
    expect(projectRepeatedReads(messages, messages, tools)).toBe(messages)
  })

  it('never compares a shortened preview, a partial multi-block result or an unmatched call', () => {
    const original = [...call('one'), ...call('two')]
    for (const index of [1, 3]) {
      const previews = original.slice()
      previews[index] = call('preview')[1]
      expect(projectRepeatedReads(original, previews, tools)).toBe(previews)
    }
    const [request, response] = call('two')
    const fragmented = [...call('one'), request, { ...response, content: [...response.content, ...response.content] }]
    expect(projectRepeatedReads(fragmented, fragmented, tools)).toBe(fragmented)
    const unrelated = [...call('one'), request, call('three')[1]]
    expect(projectRepeatedReads(unrelated, unrelated, tools)).toBe(unrelated)
  })

  it('leaves calls with different arguments, short reads, unlisted actions, and auxiliary requests intact', () => {
    const short = text.slice(1)
    const messages = [
      ...call('one'), ...call('two', text, 'read', '{"path":"b"}'),
      ...call('three', short), ...call('four', short),
      ...call('five', text, 'write'), ...call('six', text, 'write'),
    ]
    expect(projectRepeatedReads(messages, messages, definitions('read', 'write'))).toBe(messages)
    const repeated = [...call('one'), ...call('two')]
    expect(projectRepeatedReads(repeated, repeated)).toBe(repeated)
    expect(projectRepeatedReads(repeated, repeated, definitions('grep'))).toBe(repeated)
  })

  it('keeps parallel tool IDs paired and removes over 85% of repeated text bytes on ten reads', () => {
    const read = Array.from({ length: 10 }, (_, i) => call('read-' + String(i), '合同条款'.repeat(1000)))
    const batch = createAssistantMessage({ source, content: read.flatMap(([assistant]) => [...assistant.content]) })
    const original = [batch, ...read.map(([, result]) => result).reverse()]
    const projected = projectRepeatedReads(original, original, tools)
    expect(projected[1]).toBe(original[1])
    expect(projected.slice(2)).toMatchObject(original.slice(2).map(({ id }) => ({ id })))
    expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThan(0.15 * Buffer.byteLength(JSON.stringify(original)))
    expect(projectRepeatedReads(original, original, tools)).toEqual(projected)
  })
})
