/** Legacy offset concurrency while a document spans multiple PDF batches. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { DocumentReader } from '../src/document-reader.ts'
import { readPdfText } from '../src/local-pdf.ts'
import { textPdf } from './annotated-pdf.ts'

it.each([
  { pressure: false, persistent: false, offset: 2 },
  { pressure: true, persistent: false, offset: 1 },
  { pressure: true, persistent: true, offset: 2 },
  { pressure: true, persistent: false, offset: 2 },
])('does not reupload settled pages for simultaneous previews %j', async ({ pressure, persistent, offset }) => {
  const reader = new DocumentReader()
  const owner = {}
  const dir = await mkdtemp(join(tmpdir(), 'synthetic-'))
  const run = persistent ? { resume: { dir, secret: Buffer.alloc(32, 1) } } : {}
  const labels = Array.from({ length: 17 }, (_, i) => 'source-' + String(i + 1))
  const data = Buffer.from(textPdf(labels))
  const input = { key: 'synthetic', size: data.length, data, pageCount: labels.length, verify: async (signal: AbortSignal) => { signal.throwIfAborted() } }
  const sent: string[][] = []
  const ids = new Set<string>()
  const send = async (pdf: Uint8Array, _signal?: AbortSignal, _indexes?: readonly number[], id?: string) => {
    const group = (await readPdfText(pdf)).map(page => page.text)
    sent.push(group)
    if (id) ids.add(id)
    if (pressure && sent.length === 2) {
      // Evict the first batch while the last page is still in flight.
      for (let i = 0; i < 32; i++) {
        const gif = Buffer.from('47494638396101000100800000000000ffffff2c00000000010001000002024401003b', 'hex')
        gif[13] = i
        await reader.read(owner, gif, { path: 'image.gif', source: 'cloud' }, async () => ({
          page_count: 1, pages: [{ index: 0, text: 'test', finish_reason: 'stop' }],
        }))
      }
    }
    const pages = group.map((text, index) => ({ index, text, finish_reason: text === labels[0] ? 'length' : 'stop' }))
    return { page_count: pages.length, pages }
  }
  const read = (start_offset: number) => reader.read(owner, input, {
    path: 'input.pdf', source: 'cloud', start_page: 1, start_offset,
  }, send, undefined, run)
  try {
    const [a, b] = await Promise.all([read(1), read(offset)])
    expect(a.page_count).toBe(17)
    expect(b.page_count).toBe(17)
    expect(ids.size).toBe(sent.length)
    expect(sent.flat()).toEqual(labels)
  } finally {
    await reader.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each([true, false])('checks each offset at the original first page of a shared read (selection %s)', async (selected) => {
  const reader = new DocumentReader()
  const owner = {}
  const data = Buffer.from(textPdf(['first', 'second', 'last']))
  const indexes = selected ? [1, 2] : [0, 1, 2]
  let calls = 0
  const send = async () => {
    calls++
    const pages = indexes.map((_, index) => ({ index, text: index === 0 ? 'a' : 'longer text', finish_reason: 'stop' }))
    return { page_count: pages.length, pages }
  }
  const read = (start_offset: number) => reader.read(owner, data, {
    path: 'input.pdf', source: 'cloud', start_offset, ...(selected ? { pages: [3, 2] } : {}),
  }, send)
  try {
    const [valid] = await Promise.all([read(0), expect(read(3)).rejects.toThrow('start_offset')])
    expect(valid.pages.map(page => page.index)).toEqual(indexes)
    expect(calls).toBe(1)
  } finally { await reader.dispose() }
})
