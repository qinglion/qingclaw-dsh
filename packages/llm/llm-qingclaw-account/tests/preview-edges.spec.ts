/** Cloud preview continuations with no reusable page cache. */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { DocumentReader } from '../src/document-reader.ts'
import { formatOcrPreview } from '../src/ocr-output.ts'
import { textPdf } from './annotated-pdf.ts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const image = { path: 'input.png', source: 'cloud', start_page: 1 } as const
const text = Array.from({ length: 1_600 }, (_, i) => String(i + 10_000)).join(', ')
const receipt = { page_count: 1, pages: [{ index: 0, text, finish_reason: 'stop' }], note: 'Review the source.' }

function continuation(preview: string) {
  const cursor = JSON.parse(preview.split('\n')[0]!) as { next_page: number; next_offset: number; next_page_version: string }
  expect(cursor.next_page).toBe(1)
  expect(cursor.next_offset).toBeGreaterThan(0)
  expect(cursor.next_page_version).toMatch(/^[a-f0-9]{16}$/u)
  return { start_page: cursor.next_page, start_offset: cursor.next_offset, start_page_version: cursor.next_page_version }
}

it('shares an uncached image upload across simultaneous legacy offsets', async () => {
  const reader = new DocumentReader()
  const owner = {}
  const upload = vi.fn(async () => receipt)
  const read = async (offset: number) => {
    const result = await reader.read(owner, png, { ...image, start_offset: offset }, upload)
    return formatOcrPreview(result, offset, 1)
  }
  try {
    const [a, b] = await Promise.all([read(1), read(2)])
    expect(a).toContain('Page 1\n' + text.slice(1, 16))
    expect(b).toContain('Page 1\n' + text.slice(2, 16))
    expect(upload).toHaveBeenCalledOnce()
  } finally { await reader.dispose() }
})

it('stops automatic retries when a preview marker cannot be checked before another image upload', async () => {
  const reader = new DocumentReader()
  const owner = {}
  const upload = vi.fn(async () => receipt)
  try {
    const cursor = continuation(formatOcrPreview(await reader.read(owner, png, image, upload)))
    const next = reader.read(owner, png, { ...image, ...cursor }, upload)
    await expect(next).rejects.toThrow(/do not retry automatically.*check the previous order/iu)
    expect(upload).toHaveBeenCalledOnce()
  } finally { await reader.dispose() }
})

it('continues the first local page after a short whole-PDF order conflicts', async () => {
  const reader = new DocumentReader()
  const owner = {}
  // Keep the text inside the page without changing stream lengths or xref offsets.
  const data = Buffer.from(textPdf([text]).replace('/F1 12 Tf 20 60 Td', '/F1 .03 Tf 0 60 Td'))
  const args = { path: 'example.pdf', source: 'cloud' } as const
  const upload = vi.fn(async () => { throw new LlmError('Already submitted.', 'HTTP_409') })
  try {
    const first = await reader.read(owner, data, args, upload)
    expect(first.processing.pdf_order_check_pages).toEqual([1])
    const preview = formatOcrPreview(first)
    const cursor = continuation(preview)
    const next = await reader.read(owner, data, { ...args, ...cursor }, upload)
    expect(next.processing.pdf_order_check_pages).toEqual([1])
    const rest = formatOcrPreview(next, cursor.start_offset, 1, cursor.start_page_version)
    expect(preview.split('Page 1\n')[1]! + rest.split('Page 1\n')[1]!).toBe(text)
    expect(upload).toHaveBeenCalledOnce()
  } finally { await reader.dispose() }
})

it('checks image markers independently while another uncached read is in flight', async () => {
  const reader = new DocumentReader()
  const owner = {}
  const upload = vi.fn(async () => receipt)
  try {
    const initial = await reader.read(owner, png, image, upload)
    const cursor = continuation(formatOcrPreview(initial))
    const fresh = reader.read(owner, png, image, upload)
    const shared = reader.read(owner, png, { ...image, ...cursor }, upload)
    const stale = reader.read(owner, png, { ...image, ...cursor, start_offset: cursor.start_offset - 1 }, upload)
    await Promise.all([
      expect(fresh).resolves.toMatchObject({ pages: [{ text }] }),
      expect(shared).resolves.toMatchObject({ pages: [{ text }] }),
      expect(stale).rejects.toThrow('start_offset'),
    ])
    expect(upload).toHaveBeenCalledTimes(2)
  } finally { await reader.dispose() }
})
