import { copyFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { formatOcrPreview } from '../src/ocr-output.ts'
import { PdfProgress, resumeScope } from '../src/ocr-resume.ts'
import { DocumentReader } from '../src/document-reader.ts'
import * as largePdf from '../src/large-pdf.ts'
import * as localPdf from '../src/local-pdf.ts'
import * as localDocument from '../src/local-document.ts'
import { annotatedPdf } from './annotated-pdf.ts'

let dir: string
const contexts: Context[] = []
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'qc-ocr-store-')) })
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  await rm(dir, { force: true, recursive: true })
  vi.restoreAllMocks()
})

async function scope(session = 'session', token = 'signed-in') {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.provide('profileContext', { name: 'desktop', dir })
  ctx.provide('deepseekAccount', { getPlatformSession: async () => token ? { origin: 'https://platform.test', token } : null })
  const result = await resumeScope(ctx, session)
  if (!result) throw new Error('Missing test scope')
  return result
}

const page = { index: 1, finish_reason: 'stop', text: 'private account statement', source: 'local_ocr' as const }

it('keeps verified pages across restarts independently of the memory limit and isolates accounts, source versions and sessions', async () => {
  const first = await scope()
  const store = (await PdfProgress.open(first, 'private.pdf-v1'))!
  const big = { ...page, index: 2, text: 'x'.repeat(4_300_000) }
  store.save(5, new Map(), [page, big, { ...page, index: 3, finish_reason: 'unresolved' }])
  store.close()
  const db = await readFile(join(first.dir, 'resume-v1.sqlite'))
  for (const word of [page.text, 'private.pdf', 'signed-in']) expect(db.includes(word)).toBe(false)
  for (const other of [await scope('other'), await scope('session', 'other-token'), await scope('session', '')]) {
    const handle = (await PdfProgress.open(other, 'private.pdf-v1'))!
    expect(handle.pages.size).toBe(0)
    handle.close()
  }
  const changed = (await PdfProgress.open(first, 'private.pdf-v2'))!
  expect(changed.pages.size).toBe(0)
  changed.close()
  const restored = (await PdfProgress.open(await scope(), 'private.pdf-v1'))!
  expect(restored.pages.size).toBe(2)
  expect(restored.pages.get(1)).toEqual(page)
  expect(restored.pages.get(2)?.text.length).toBe(big.text.length)
  restored.close()
})

it('uses durable offline storage and prevents a stale writer from replacing an in-flight order', async () => {
  const offline = await scope('case', '')
  const first = (await PdfProgress.open(offline, 'key'))!
  const stale = (await PdfProgress.open(offline, 'key'))!
  first.save(5, new Map([['[3]', { id: 'paid', indexes: [3] }]]), [page])
  expect(() => { stale.save(5, new Map()) }).toThrow('Failed to save PDF progress')
  stale.close()
  first.close()
  const restored = (await PdfProgress.open(await scope('case', ''), 'key'))!
  expect(restored.pending.get('[3]')).toMatchObject({ id: 'paid', blocked: true, interrupted: true })
  expect(restored.pages.get(1)).toEqual(page)
  restored.close()
  const db = new DatabaseSync(join(offline.dir, 'resume-v1.sqlite'))
  db.exec('UPDATE progress SET data=zeroblob(32) WHERE slot=1')
  db.close()
  await expect(PdfProgress.open(offline, 'key')).rejects.toThrow('could not be verified')
})

it('recovers an ordinary PDF without charging twice and keeps explicit accuracy checks separate', async () => {
  const upload = vi.fn(async () => ({ page_count: 1, pages: [{ index: 0, text: 'private', finish_reason: 'stop' }] }))
  const args = { path: 'private.pdf', source: 'cloud' as const }
  const buffer = new Uint8Array([1, 2])
  const read = async (quality: 'fast' | 'accurate') => {
    const reader = new DocumentReader()
    const result = await reader.read({}, buffer, { ...args, quality }, upload, undefined, { resume: await scope() })
    await reader.dispose()
    return result
  }
  await read('fast')
  expect((await read('fast')).processing).toMatchObject({ cached_pages: [1], cloud_ocr_pages: 0 })
  expect(upload).toHaveBeenCalledOnce()
  await read('accurate')
  expect(upload).toHaveBeenCalledTimes(2)
})

it.each([2, 17])('disposes the reader during the initial page count of a %i-page PDF', async (count) => {
  const reader = new DocumentReader()
  const data = annotatedPdf({ count })
  const args = { path: 'marked.pdf', source: 'cloud' as const, pages: [1] }
  const upload = vi.fn(async () => ({ page_count: 1, pages: [{ index: 0, text: 'one', finish_reason: 'stop' }] }))
  const read = reader.read({}, data, args, upload, undefined, { resume: await scope() })
  const aborted = expect(read).rejects.toMatchObject({ name: 'AbortError' })
  await reader.dispose()
  await aborted
  expect(upload).not.toHaveBeenCalled()
})

it.each([1, 2])('keeps an upload alive only for another reader of the same selection (second page %i)', async (secondPage) => {
  const reader = new DocumentReader()
  const data = annotatedPdf({ count: 2 })
  const owner = {}
  const run = { resume: await scope() }
  const args = { path: 'marked.pdf', source: 'cloud' as const, pages: [1] }
  const controller = new AbortController()
  const started = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<undefined>()
  vi.spyOn(localPdf, 'pdfPageCount').mockResolvedValue(2)
  const upload = vi.fn(async (_bytes: Uint8Array, signal?: AbortSignal) => {
    if (!signal) throw new Error('Missing upload signal')
    started.resolve(signal)
    await release.promise
    signal.throwIfAborted()
    return { page_count: 1, pages: [{ index: 0, text: 'one', finish_reason: 'stop' }] }
  })
  const first = reader.read(owner, data, args, upload, controller.signal, run)
  const second = reader.read(owner, data, { ...args, pages: [secondPage] }, upload, undefined, run)
  try {
    const signal = await started.promise
    controller.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    const aborted = signal.aborted
    release.resolve(undefined)
    const result = await second
    expect(aborted).toBe(secondPage !== 1)
    expect(result.pages.map(item => item.index)).toEqual([secondPage - 1])
    expect(upload).toHaveBeenCalledOnce()
    if (secondPage === 1) expect(result.processing.cloud_ocr_pages).toBe(1)
    else expect(result.note).toContain('previous OCR order')
  } finally {
    release.resolve(undefined)
    await reader.dispose()
  }
})

it('propagates an earlier failure without replaying the same checkpoint under a new live owner', async () => {
  const reader = new DocumentReader()
  const run = { resume: await scope() }
  const args = { path: 'marked.pdf', source: 'cloud' as const }
  const failure = new DOMException('Request cancelled by transport', 'AbortError')
  const upload = vi.fn(async () => { throw failure })
  const data = annotatedPdf({ count: 2 })
  try {
    const read = () => reader.read({}, data, args, upload, undefined, run)
    await Promise.all([expect(read()).rejects.toBe(failure), expect(read()).rejects.toBe(failure)])
    expect(upload).toHaveBeenCalledOnce()
  } finally {
    await reader.dispose()
  }
})

it('does not resubmit a timed-out cloud read for a concurrent owner of the same checkpoint', async () => {
  const reader = new DocumentReader()
  const run = { resume: await scope() }
  const args = { path: 'marked.pdf', source: 'cloud' as const, pages: [1] }
  const upload = vi.fn(async () => { throw new Error('test timeout') })
  const data = annotatedPdf({ count: 2 })
  try {
    const read = () => reader.read({}, data, args, upload, undefined, run)
    for (const result of await Promise.all([read(), read()])) {
      expect(result.processing.cloud_ocr_pages).toBeNull()
      expect(result.pages[0]?.text).toBe('Page 1')
    }
    expect(upload).toHaveBeenCalledOnce()
  } finally {
    await reader.dispose()
  }
})

it.each([2, 17])('keeps an independent reader out of a live %i-page upload, then shares the saved pages', async (count) => {
  const first = new DocumentReader()
  const second = new DocumentReader()
  const data = annotatedPdf({ count })
  const args = { path: 'example.pdf', source: 'cloud' as const, pages: [1, 2] }
  const current = await scope()
  const other = await scope()
  const entered = Promise.withResolvers<undefined>()
  const done = Promise.withResolvers<undefined>()
  const send = vi.fn(async () => {
    entered.resolve(undefined)
    await done.promise
    return { page_count: 2, pages: [0, 1].map(index => ({ index, text: 'page ' + String(index + 1), finish_reason: 'stop' })) }
  })
  const firstRead = first.read({}, data, args, send, undefined, { resume: current })
  const another = () => second.read({}, data, args, send, undefined, { resume: other })
  try {
    await Promise.race([entered.promise, firstRead])
    await expect(another()).rejects.toMatchObject({ code: 'OCR_CONCURRENT_READER' })
    expect(send).toHaveBeenCalledOnce()
    done.resolve(undefined)
    expect((await firstRead).processing.cloud_ocr_pages).toBe(2)
    expect((await another()).processing).toMatchObject({ cached_pages: [1, 2], cloud_ocr_pages: 0 })
    expect(send).toHaveBeenCalledOnce()
  } finally {
    done.resolve(undefined)
    await Promise.allSettled([firstRead, first.dispose(), second.dispose()])
  }
}, 20_000)

it('keeps checkpoint ownership scoped to the document and releases it after errors', async () => {
  const here = await scope()
  const different = await scope('other')
  const signal = new AbortController().signal
  const read = vi.fn(async (progress: PdfProgress | undefined) => progress?.total)
  await expect(PdfProgress.use(here, 'first', signal, async () => {
    await expect(PdfProgress.use(here, 'first', signal, read)).rejects.toMatchObject({ code: 'OCR_CONCURRENT_READER' })
    expect(read).not.toHaveBeenCalled()
    expect(await PdfProgress.use(different, 'first', signal, read)).toBe(0)
    expect(await PdfProgress.use(here, 'other', signal, read)).toBe(0)
    throw new Error('test failure')
  })).rejects.toThrow('test failure')
  expect(await PdfProgress.use(here, 'first', signal, read)).toBe(0)
  expect(read).toHaveBeenCalledTimes(3)
})

it('retires an idle document as a whole after thirty days', async () => {
  const owner = await scope()
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const doc = (await PdfProgress.open(owner, 'source'))!
  doc.save(2, new Map(), [page])
  doc.close()
  clock.mockReturnValue(now + 31 * 86_400_000)
  const after = (await PdfProgress.open(owner, 'source'))!
  expect(after.total).toBe(0)
  expect(after.pages.size).toBe(0)
  after.close()
})

it.each(['HTTP_409', 'INVALID_RESPONSE'] as const)('keeps readable pages under review after %s without holding unrelated pages', async (code) => {
  const data = annotatedPdf({ count: 3, pages: [] })
  const run = { resume: await scope() }
  const upload = vi.fn(async () => ({ page_count: 1, pages: [{ index: 0, text: 'verified', finish_reason: 'stop' }] }))
    .mockRejectedValueOnce(new LlmError('No receipt', code))
  const read = async (pages: number[]) => {
    const reader = new DocumentReader()
    try { return await reader.read({}, data, { path: 'example.pdf', source: 'cloud', pages }, upload, undefined, run) }
    finally { await reader.dispose() }
  }
  expect((await read([1, 3])).processing.pdf_order_check_pages).toEqual([1, 3])
  const mixed = await read([2, 3])
  expect(mixed.pages.map(p => p.text)).toEqual(['verified', 'Page 3'])
  expect(mixed.processing).toMatchObject({ cloud_ocr_pages: 1, unresolved_pages: [], pdf_order_check_pages: [3] })
  expect((await read([1, 2])).processing).toMatchObject({ cached_pages: [2], pdf_order_check_pages: [1] })
  expect(upload).toHaveBeenCalledTimes(2)
})

it('defers a timed-out group for a queued wider read and preserves its ID for a later retry', async () => {
  const data = annotatedPdf({ count: 2, pages: [] })
  const run = { resume: await scope() }
  const reader = new DocumentReader()
  const orders: (string | undefined)[] = []
  const upload = async (_bytes: Uint8Array, _signal?: AbortSignal, _pages?: readonly number[], id?: string) => {
    orders.push(id)
    if (orders.length === 1) throw new LlmError('No receipt', 'TIMEOUT')
    return { page_count: 1, pages: [{ index: 0, text: 'verified', finish_reason: 'stop' }] }
  }
  const read = (pages: number[]) => reader.read({}, data, { path: 'example.pdf', source: 'cloud', pages }, upload, undefined, run)
  try {
    const [first, next] = await Promise.all([read([1]), read([1, 2])])
    expect(first.processing.pdf_order_check_pages).toEqual([1])
    expect(next.pages.map(p => p.text)).toEqual(['Page 1', 'verified'])
    expect(next.processing.pdf_order_check_pages).toEqual([1])
    expect(orders).toHaveLength(2)
    expect(orders[0]).toBeTruthy()
    expect(orders[1]).not.toBe(orders[0])
    const retry = await read([1, 2])
    expect(retry.processing).toMatchObject({ cloud_ocr_pages: 1, cached_pages: [2] })
    expect(retry.processing.pdf_order_check_pages).toBeUndefined()
    expect(orders).toEqual([orders[0], orders[1], orders[0]])
  } finally { await reader.dispose() }
})

it('stops resending a conflicted order even in a new process scope', async () => {
  const { OcrTrace } = await import('../src/ocr-run.ts')
  const upload = vi.fn(async () => { throw new LlmError('Already submitted.', 'HTTP_409') })
  for (let i = 0; i < 2; i++) {
    const reader = new DocumentReader()
    const trace = new OcrTrace()
    const run = { resume: await scope(), trace }
    const args = { path: 'case.pdf', source: 'cloud' as const }
    await expect(reader.read({}, new Uint8Array([1, 2]), args, upload, undefined, run)).rejects.toMatchObject({ code: 'HTTP_409' })
    expect(trace.cloud).toBe('order_conflict')
    await reader.dispose()
  }
  expect(upload).toHaveBeenCalledOnce()
})

it('retains the original order and stops after a conflict on a memory-only whole PDF', async () => {
  const reader = new DocumentReader()
  const owner = {}
  const orders: (string | undefined)[] = []
  const upload = vi.fn(async (_payload: Uint8Array, _signal?: AbortSignal, _pages?: readonly number[], id?: string) => {
    orders.push(id)
    if (orders.length === 1) throw new LlmError('No receipt', 'TIMEOUT')
    throw new LlmError('Already submitted.', 'HTTP_409')
  })
  const read = () => reader.read(owner, new Uint8Array([1, 2]), { path: 'case.pdf', source: 'cloud' }, upload)
  try {
    await expect(read()).rejects.toMatchObject({ code: 'TIMEOUT' })
    await expect(read()).rejects.toMatchObject({ code: 'HTTP_409' })
    await expect(read()).rejects.toMatchObject({ code: 'HTTP_409' })
    expect(orders).toHaveLength(2)
    expect(orders[0]).toBeTruthy()
    expect(orders[1]).toBe(orders[0])
  } finally { await reader.dispose() }
})

it('keeps the first 32 unconfirmed orders when memory is full and allows the original order to finish', async () => {
  const reader = new DocumentReader()
  const owner = {}
  vi.spyOn(localPdf, 'wholePdfUploadCount').mockResolvedValue(1)
  vi.spyOn(localDocument, 'readLocalDocument').mockRejectedValue(new Error('Unavailable'))
  const orders: (string | undefined)[] = []
  const upload = async (_payload: Uint8Array, _signal?: AbortSignal, _pages?: readonly number[], id?: string) => {
    orders.push(id)
    if (orders.length <= 32) throw new LlmError('No receipt', 'TIMEOUT')
    return { page_count: 1, pages: [{ index: 0, text: 'Complete', finish_reason: 'stop' }] }
  }
  const read = (index: number) => reader.read(owner, Uint8Array.of(index), { path: 'case.pdf', source: 'cloud' }, upload)
  try {
    for (let i = 0; i < 32; i++) await expect(read(i)).rejects.toMatchObject({ code: 'TIMEOUT' })
    await expect(read(32)).rejects.toThrow('Check pending OCR orders')
    expect(new Set(orders).size).toBe(32)
    expect((await read(0)).processing.cloud_ocr_pages).toBe(1)
    expect(orders[32]).toBe(orders[0])
    expect((await read(32)).processing.cloud_ocr_pages).toBe(1)
    expect(new Set(orders).size).toBe(33)
  } finally { await reader.dispose() }
})

it.each([-1, 1])('does not silently resubmit after losing PDF checkpoint slot %i', async (slot) => {
  const resume = await scope()
  const args = { path: 'case.pdf', source: 'cloud' as const }
  const file = annotatedPdf({ count: 2, pages: [] })
  const upload = vi.fn(async () => ({
    page_count: 2, pages: [0, 1].map(index => ({ index, text: 'Complete', finish_reason: 'stop' })),
  }))
  const read = async () => {
    const reader = new DocumentReader()
    try { return await reader.read({}, file, args, upload, undefined, { resume }) }
    finally { await reader.dispose() }
  }
  expect((await read()).processing.cloud_ocr_pages).toBe(2)
  const db = new DatabaseSync(join(resume.dir, 'resume-v1.sqlite'))
  try {
    const removed = db.prepare('DELETE FROM progress WHERE slot=?').run(slot)
    expect(removed.changes).toBe(1)
  } finally { db.close() }
  await expect(read()).rejects.toMatchObject({ code: 'OCR_PROGRESS' })
  expect(upload).toHaveBeenCalledOnce()
})

it.each([
  { count: 4, selection: [1, 3], persistent: true },
  { count: 4, selection: [1, 3], persistent: false },
  { count: 2, selection: [1, 2], persistent: false },
  { count: 31, selection: [3, 25], persistent: false },
  { count: 21, selection: Array.from({ length: 19 }, (_, i) => i + 1), persistent: false },
])('resumes an outstanding selection before widening to all $count pages (persistent=$persistent)', async ({ count, selection, persistent }) => {
  const file = annotatedPdf({ count, pages: [] })
  const run = persistent ? { resume: await scope() } : {}
  const owner = {}
  let reader = new DocumentReader()
  const orders: string[] = []
  const sent: number[][] = []
  const upload = async (payload: Uint8Array, _signal?: AbortSignal, _pages?: readonly number[], id?: string) => {
    if (!id) throw new Error('Missing PDF order')
    orders.push(id)
    const pages = (await localPdf.readPdfText(payload)).map(({ text }, index) => ({ index, text, finish_reason: 'stop' }))
    sent.push(pages.map(page => Number(page.text.split(' ')[1])))
    if (orders.length <= 2) throw new LlmError('No receipt', 'TIMEOUT')
    return { page_count: pages.length, pages }
  }
  const read = (pages?: number[]) => reader.read(owner, file,
    { path: 'case.pdf', source: 'cloud', ...(pages ? { pages } : {}) }, upload, undefined, run)
  try {
    expect((await read(selection)).processing.cloud_ocr_pages).toBeNull()
    expect((await read(selection)).processing.cloud_ocr_pages).toBeNull()
    if (persistent) {
      await reader.dispose()
      reader = new DocumentReader()
    }
    const all = Array.from({ length: count }, (_, i) => i + 1)
    const restored = await read()
    expect(restored.processing.cloud_ocr_pages).toBe(count)
    expect(restored.pages.map(p => p.index + 1)).toEqual(all)
    expect(sent.slice(0, 3)).toEqual([selection, selection, selection])
    expect(new Set(orders.slice(0, 3)).size).toBe(1)
    expect(new Set(orders.slice(2)).size).toBe(orders.length - 2)
    expect(sent.slice(3).flat()).toEqual(all.filter(n => !selection.includes(n)))
    expect((await read()).processing.cached_pages).toEqual(all)
  } finally { await reader.dispose() }
})

it('preserves a memory-only PDF order across a changed selection after a lost response', async () => {
  const reader = new DocumentReader()
  const owner = {}
  const file = annotatedPdf({ count: 3, pages: [] })
  const orders: (string | undefined)[] = []
  const upload = async (payload: Uint8Array, _signal?: AbortSignal, _pages?: readonly number[], id?: string) => {
    orders.push(id)
    if (orders.length === 1) throw new LlmError('No receipt', 'TIMEOUT')
    const pages = (await localPdf.readPdfText(payload)).map(({ text }, index) => ({ index, text, finish_reason: 'stop' }))
    return { page_count: pages.length, pages }
  }
  const read = (pages: number[]) => reader.read(owner, file, { path: 'case.pdf', pages, source: 'cloud' }, upload)
  try {
    expect((await read([1, 3])).processing.cloud_ocr_pages).toBeNull()
    expect((await read([3])).pages[0]?.text).toBe('Page 3')
    expect(orders).toHaveLength(1)
    expect((await read([3, 1])).processing.cloud_ocr_pages).toBe(2)
    expect(orders[0]).toBeTruthy()
    expect(orders).toEqual([orders[0], orders[0]])
    expect((await read([1, 3])).processing.cached_pages).toEqual([1, 3])
  } finally { await reader.dispose() }
})

it.each([
  { count: 2, persistent: false }, { count: 2, persistent: true }, { count: 17, persistent: true },
])('keeps auto-mode pages in their pending group after local recovery ($count pages, persistent=$persistent)', async ({ count, persistent }) => {
  const reader = new DocumentReader()
  const owner = {}
  const file = annotatedPdf({ count, pages: [] })
  const run = persistent ? { resume: await scope() } : {}
  const local = localDocument.readLocalDocument
  let recovered = false
  vi.spyOn(localDocument, 'readLocalDocument').mockImplementation(async (...args) => {
    const result = await local(...args)
    if (!recovered) {
      for (const row of result.pages) row.finish_reason = 'review'
      result.processing.unresolved_pages = result.pages.map(row => row.index + 1)
    }
    return result
  })
  const orders: (string | undefined)[] = []
  const upload = async (_payload: Uint8Array, _signal?: AbortSignal, _pages?: readonly number[], id?: string) => {
    orders.push(id)
    if (orders.length === 1) throw new LlmError('No receipt', 'TIMEOUT')
    return { page_count: 2, pages: [0, 1].map(index => ({ index, text: 'Complete', finish_reason: 'stop' })) }
  }
  const read = (pages: number[]) => reader.read(owner, file, { path: 'example.pdf', pages, source: 'auto' }, upload, undefined, run)
  try {
    expect((await read([1, 2])).processing.cloud_ocr_pages).toBeNull()
    recovered = true
    expect((await read([1])).pages[0]?.text).toBe('Page 1')
    recovered = false
    expect((await read([1, 2])).processing.cloud_ocr_pages).toBe(2)
    expect(orders[0]).toBeTruthy()
    expect(orders).toEqual([orders[0], orders[0]])
    expect((await read([1, 2])).processing.cached_pages).toEqual([1, 2])
  } finally { await reader.dispose() }
})

it.each(['ranged', 'short'])('retains paid review pages without disk storage for a %s PDF', async (mode) => {
  const reader = new DocumentReader()
  const owner = {}
  const data = annotatedPdf({ count: 2, pages: [] })
  const input = mode === 'short' ? data : {
    key: 'ranged', size: data.length, verify: async (signal: AbortSignal) => { signal.throwIfAborted() },
    read: async (offset: number, length: number) => data.subarray(offset, offset + length),
  }
  vi.spyOn(localDocument, 'readLocalDocument').mockRejectedValue(new Error('Local OCR unavailable.'))
  const upload = vi.fn(async () => ({ page_count: 1, pages: [{ index: 0, text: '人民币38.590.43元', finish_reason: 'stop' }] }))
  const read = () => reader.read(owner, input, { path: 'scan.pdf', pages: [2], source: 'cloud', quality: 'accurate' }, upload)
  try {
    expect((await read()).processing).toMatchObject({ review_pages: [2], unresolved_pages: [2], cloud_ocr_pages: 1 })
    expect((await read()).processing).toMatchObject({ review_pages: [2], unresolved_pages: [2], cached_pages: [2], cloud_ocr_pages: 0 })
    expect(upload).toHaveBeenCalledOnce()
  } finally { await reader.dispose() }
})

it.each(['ranged', 'short'])('prevents repeat orders for a paid page exceeding the %s memory cache', async (mode) => {
  const reader = new DocumentReader()
  const owner = {}
  const data = annotatedPdf({ count: 2, pages: [] })
  const input = mode === 'short' ? data : {
    key: 'ranged', size: data.length, verify: async (signal: AbortSignal) => { signal.throwIfAborted() },
    read: async (offset: number, length: number) => data.subarray(offset, offset + length),
  }
  const body = 'abc'.repeat(1_400_000)
  const receipt = (text: string) => ({ page_count: 1, pages: [{ index: 0, text, finish_reason: 'stop' }] })
  const upload = vi.fn(async () => receipt('Second')).mockResolvedValueOnce(receipt(body))
  const read = (pages?: number[]) => reader.read(owner, input, { path: 'example.pdf', source: 'cloud', ...(pages ? { pages } : {}) }, upload)
  try {
    const first = await read([1])
    expect(first.pages[0]?.text.length).toBe(body.length)
    await expect(read([1])).rejects.toMatchObject({ code: 'OCR_CACHE_LIMIT' })
    expect(first.note).toContain('memory cache')
    await expect(read()).rejects.toMatchObject({ code: 'OCR_CACHE_LIMIT' })
    expect((await read([2])).pages[0]?.text).toBe('Second')
    expect((await read([2])).processing.cached_pages).toEqual([2])
    await expect(read([1, 2])).rejects.toMatchObject({ code: 'OCR_CACHE_LIMIT' })
    expect(upload).toHaveBeenCalledTimes(2)
  } finally { await reader.dispose() }
})

it('uses a distinct lock name and releases it after a checkpoint read', async () => {
  const owner = await scope()
  const { createHmac } = await import('node:crypto')
  const key = 'sample'
  const secret = createHmac('sha256', owner.secret).update(key).digest('hex')
  await PdfProgress.use(owner, key, new AbortController().signal, async () => {
    const names = (await readdir(owner.dir)).filter(name => name.endsWith('.lock'))
    expect(names).toHaveLength(1)
    expect(names[0]).not.toContain(secret)
    expect(names[0]).not.toContain(key)
  })
  expect((await readdir(owner.dir)).some(name => name.endsWith('.lock'))).toBe(false)
})

it.each([
  { count: 2, subset: false }, { count: 4, subset: true }, { count: 17, subset: true },
])('does not resubmit a checkpoint captured during dispatch (pages=$count, selection=$subset)', async ({ count, subset }) => {
  const original = await scope()
  const restored = { ...original, dir: await mkdtemp(join(dir, 'restored-')) }
  const data = annotatedPdf({ count, pages: [] })
  const selection = subset ? [1, 3] : [1, 2]
  const args = { path: 'example.pdf', source: 'cloud' as const, ...(subset ? { pages: selection } : {}) }
  const upload = vi.fn(async () => {
    // Capture only the committed journal. The restarted reader never sees
    // the first process's receipt, as with a kill after the server accepted.
    await copyFile(join(original.dir, 'resume-v1.sqlite'), join(restored.dir, 'resume-v1.sqlite'))
    return { page_count: 2, pages: [0, 1].map(index => ({ index, text: 'accepted', finish_reason: 'stop' })) }
  })
  const first = new DocumentReader()
  try { await first.read({}, data, args, upload, undefined, { resume: original }) }
  finally { await first.dispose() }
  const neverUpload = vi.fn(async () => { throw new Error('Second upload') })
  for (const pages of [selection, [1], selection]) {
    const reader = new DocumentReader()
    try {
      const request = subset || pages.length === 1 ? { ...args, pages } : args
      const result = await reader.read({}, data, request, neverUpload, undefined, { resume: restored })
      expect(result.processing).toMatchObject({ cloud_ocr_pages: 0, pdf_order_check_pages: pages })
      expect(result.pages.map(p => p.text)).toEqual(pages.map(n => 'Page ' + String(n)))
      expect(result.note).toMatch(/order/i)
    } finally { await reader.dispose() }
  }
  expect(upload).toHaveBeenCalledOnce()
  expect(neverUpload).not.toHaveBeenCalled()
  if (!subset) return
  const fresh = vi.fn(async () => ({
    page_count: 1, pages: [{ index: 0, text: 'new page', finish_reason: 'stop' }],
  }))
  for (const protectedPage of selection) {
    const reader = new DocumentReader()
    try {
      const pages = [protectedPage, 2].sort((a, b) => a - b)
      const result = await reader.read({}, data, { ...args, pages }, fresh, undefined, { resume: restored })
      expect(result.processing.pdf_order_check_pages).toEqual([protectedPage])
      expect(result.pages.find(page => page.index === 1)?.text).toBe('new page')
      expect(result.processing.cloud_ocr_pages).toBe(protectedPage === 1 ? 1 : 0)
    } finally { await reader.dispose() }
  }
  expect(fresh).toHaveBeenCalledOnce()
})

it('keeps a pending order for recovered annotations through cancellation and restart', async () => {
  const data = annotatedPdf()
  const args = { path: 'marked.pdf', pages: [1], source: 'cloud' as const }
  const controller = new AbortController()
  const orders: string[] = []
  const upload = vi.fn(async (_bytes: Uint8Array, signal?: AbortSignal, _pages?: readonly number[], id?: string) => {
    if (!id) throw new Error('Missing PDF order')
    orders.push(id)
    if (orders.length === 1) {
      controller.abort()
      if (!signal) throw new Error('Missing cancellation signal')
      if (!signal.aborted) await new Promise((resolve) => { signal.addEventListener('abort', resolve, { once: true }) })
      signal.throwIfAborted()
    }
    return { page_count: 1, pages: [{ index: 0, text: 'recognized', finish_reason: 'stop' }] }
  })
  const read = async (signal?: AbortSignal) => {
    const reader = new DocumentReader()
    try {
      return await reader.read({}, data, args, upload, signal, { resume: await scope() })
    } finally {
      await reader.dispose()
    }
  }
  await expect(read(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(upload).toHaveBeenCalledOnce()
  expect((await read()).processing).toMatchObject({ unresolved_pages: [], cloud_ocr_pages: 1 })
  expect((await read()).processing).toMatchObject({ cached_pages: [1], cloud_ocr_pages: 0 })
  expect(orders).toEqual([orders[0], orders[0]])
})

it.each([
  { count: 2, range: false, partial: false }, { count: 17, range: false, partial: false },
  { count: 17, range: true, partial: false }, { count: 2, range: false, partial: true },
])('preserves a verified receipt during cancellation ($count pages, range=$range, partial=$partial)', async ({ count, range, partial }) => {
  const reader = new DocumentReader()
  const owner = {}
  const bytes = annotatedPdf({ count, pages: [] })
  const data = range ? {
    size: bytes.length, key: 'case-v1',
    verify: async (signal: AbortSignal) => { signal.throwIfAborted() },
    read: async (offset: number, length: number) => bytes.slice(offset, offset + length),
  } : bytes
  const run = { resume: await scope() }
  const controller = new AbortController()
  const orders: string[] = []
  const upload = async (_bytes: Uint8Array, _signal?: AbortSignal, _pages?: readonly number[], id?: string) => {
    if (!id) throw new Error('Missing PDF order')
    orders.push(id)
    if (orders.length === 1) controller.abort()
    return { page_count: 2, pages: [0, 1].map(index => ({
      index, text: 'recognized', finish_reason: partial && index === 1 ? 'length' : 'stop',
    })) }
  }
  const read = (pages: number[], signal?: AbortSignal) =>
    reader.read(owner, data, { path: 'case.pdf', source: 'cloud', pages }, upload, signal, run)
  try {
    await expect(read([1, 2], controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    const narrower = await read([1])
    expect(narrower.pages[0]?.text).toBe('recognized')
    expect(narrower.processing).toMatchObject({ cloud_ocr_pages: 0, cached_pages: [1] })
    expect(orders).toHaveLength(1)
    const resumed = await read([1, 2])
    expect(resumed.processing.cloud_ocr_pages).toBe(0)
    expect(resumed.note).toBeUndefined()
    expect((await read([1, 2])).processing.cached_pages).toEqual([1, 2])
    expect(orders).toHaveLength(1)
  } finally {
    await reader.dispose()
  }
})

it.each([2, 17])('rechecks cloud eligibility after local preflight prevented an upload (%i pages)', async (count) => {
  const reader = new DocumentReader()
  const owner = {}
  const data = annotatedPdf({ count, pages: [] })
  const run = { resume: await scope(), runtime: 'test-runtime' }
  vi.spyOn(largePdf, 'inspectPdfUpload').mockResolvedValue({ count: 1 }).mockResolvedValueOnce({ count: 2 })
  const upload = vi.fn(async () => ({ page_count: 1, pages: [{ index: 0, text: 'recognized', finish_reason: 'stop' }] }))
  const read = () => reader.read(owner, data, { path: 'case.pdf', source: 'cloud', pages: [2] }, upload, undefined, run)
  try {
    const local = await read()
    expect(local.processing.cloud_ocr_pages).toBe(0)
    expect(local.pages[0]?.text).toBe('Page 2')
    expect(upload).not.toHaveBeenCalled()
    expect((await read()).pages[0]?.text).toBe('recognized')
    expect((await read()).processing.cached_pages).toEqual([2])
    expect(upload).toHaveBeenCalledOnce()
  } finally {
    await reader.dispose()
  }
})

it('retries interrupted and locally recovered batches but reuses the confirmed cloud batch in memory', async () => {
  const reader = new DocumentReader()
  const owner = {}
  const data = annotatedPdf({ count: 33, pages: [] })
  const input = {
    key: 'ranged', size: data.length, verify: async (signal: AbortSignal) => { signal.throwIfAborted() },
    read: async (offset: number, length: number) => data.subarray(offset, offset + length),
  }
  const orders: (string | undefined)[] = []
  const upload = async (payload: Uint8Array, _signal?: AbortSignal, _pages?: readonly number[], id?: string) => {
    orders.push(id)
    if (orders.length === 2) throw new Error('Connection interrupted')
    const pages = (await localPdf.readPdfText(payload)).map(({ text }, index) => ({ index, text, finish_reason: 'stop' }))
    return { page_count: pages.length, pages }
  }
  const read = () => reader.read(owner, input, { path: 'case.pdf', source: 'cloud' }, upload)
  try {
    const partial = await read()
    expect(partial.processing).toMatchObject({ cloud_ocr_pages: null, confirmed_cloud_ocr_pages: 16 })
    expect(partial.pages.at(-1)?.text).toBe('Page 33')
    expect(orders).toHaveLength(2)
    expect((await read()).processing).toMatchObject({
      cloud_ocr_pages: 17, cached_pages: Array.from({ length: 16 }, (_, index) => index + 1),
    })
    expect(orders).toHaveLength(4)
    expect(orders[1]).toBeDefined()
    expect(orders[1]).toBe(orders[2])
  } finally {
    await reader.dispose()
  }
})

it('retains a confirmed paid page for review without billing it a second time', async () => {
  const args = { path: 'scan.pdf', source: 'cloud' as const, quality: 'accurate' as const }
  const upload = vi.fn(async () => ({ page_count: 1, pages: [{ index: 0, text: '人民币38.590.43元', finish_reason: 'stop' }] }))
  for (const expected of [1, 0]) {
    const reader = new DocumentReader()
    const result = await reader.read({}, new Uint8Array([1, 2]), args, upload, undefined, { resume: await scope() })
    expect(result.processing).toMatchObject({ review_pages: [1], unresolved_pages: [1], cloud_ocr_pages: expected })
    await reader.dispose()
  }
  expect(upload).toHaveBeenCalledOnce()
})

it.each([3, 17])('checks the cached starting page before paying for the next page of a %i-page PDF', async (count) => {
  const data = annotatedPdf({ count, pages: [] })
  const run = { resume: await scope() }
  const reader = new DocumentReader()
  const first = count - 1
  const upload = vi.fn(async () => ({
    page_count: 1, pages: [{ index: 0, text_layer: 'L', text: '🦁ok', finish_reason: 'stop' }],
  }))
  const read = (pages: number[], start_offset = 0) => reader.read({}, data,
    { path: 'example.pdf', source: 'cloud', start_page: first, start_offset, pages }, upload, undefined, run)
  try {
    await read([first])
    const selected = [count, 1, first]
    await expect(read(selected, 7)).rejects.toThrow('omit start_offset')
    await expect(read(selected, 3)).rejects.toThrow('splits a character')
    expect(upload).toHaveBeenCalledOnce()
    // The preview contains "L\n🦁ok". A valid offset can exceed the raw OCR length.
    const result = await read(selected, 5)
    expect(result.processing).toMatchObject({ cached_pages: [first], cloud_ocr_pages: 1 })
    expect(upload).toHaveBeenCalledTimes(2)
  } finally { await reader.dispose() }
})

it('keeps a stale cached offset separate from a valid concurrent retry of the original order', async () => {
  const data = annotatedPdf({ count: 17, pages: [] })
  const run = { resume: await scope() }
  const reader = new DocumentReader()
  const orders: (string | undefined)[] = []
  const upload = async (_bytes: Uint8Array, _signal?: AbortSignal, _pages?: readonly number[], id?: string) => {
    orders.push(id)
    if (orders.length === 2) throw new LlmError('No receipt', 'TIMEOUT')
    return { page_count: 1, pages: [{ index: 0, text: 'verified', finish_reason: 'stop' }] }
  }
  const read = (pages: number[], start_offset = 0) => reader.read({}, data,
    { path: 'example.pdf', source: 'cloud', pages, start_offset }, upload, undefined, run)
  try {
    await read([16])
    expect((await read([17])).processing.pdf_order_check_pages).toEqual([17])
    const stale = expect(read([16, 17], 99)).rejects.toThrow('omit start_offset')
    const [, valid] = await Promise.all([stale, read([16, 17])])
    expect(valid.processing).toMatchObject({ cached_pages: [16], cloud_ocr_pages: 1 })
    expect(orders[1]).toBeTruthy()
    expect(orders).toEqual([orders[0], orders[1], orders[1]])
  } finally { await reader.dispose() }
})

it('does not apply the cached offset check to a later page when the starting page is missing', async () => {
  const data = annotatedPdf({ count: 17, pages: [] })
  const run = { resume: await scope() }
  const reader = new DocumentReader()
  const upload = vi.fn(async () => ({ page_count: 1, pages: [{ index: 0, text: 'full text', finish_reason: 'stop' }] }))
  upload.mockResolvedValueOnce({ page_count: 1, pages: [{ index: 0, text: 'x', finish_reason: 'stop' }] })
  const read = (start_page: number, start_offset: number) => reader.read({}, data,
    { path: 'example.pdf', source: 'cloud', start_page, start_offset }, upload, undefined, run)
  try {
    await read(17, 0)
    const result = await read(16, 5)
    expect(result.pages.map(p => p.text)).toEqual(['full text', 'x'])
    expect(result.processing).toMatchObject({ cached_pages: [17], cloud_ocr_pages: 1 })
    expect(upload).toHaveBeenCalledTimes(2)
  } finally { await reader.dispose() }
})

it.each([3, 17])('verifies same-offset versions independently after reopening a %i-page PDF', async (count) => {
  const data = annotatedPdf({ count, pages: [] })
  const run = { resume: await scope() }
  const reader = new DocumentReader()
  const text = Array.from({ length: 1_600 }, (_, i) => String(i + 10_000)).join(', ')
  const upload = vi.fn(async () => ({ page_count: 1, pages: [{ index: 0, text, finish_reason: 'stop' }] }))
  const first = count - 1
  const args = { path: 'example.pdf', source: 'cloud', start_page: first } as const
  try {
    const document = await reader.read({}, data, { ...args, pages: [first] }, upload, undefined, run)
    const preview = formatOcrPreview(document)
    const cursor = JSON.parse(preview.split('\n')[0]!) as { next_offset: number; next_page_version: string }
    expect(cursor.next_page_version).toMatch(/^[a-f0-9]{16}$/u)
    const read = (start_page_version: string) => reader.read({}, data,
      { ...args, pages: [first, count], start_page_version, start_offset: cursor.next_offset }, upload, undefined, run)
    await expect(read('0000000000000000')).rejects.toThrow('text before start_offset')
    expect(upload).toHaveBeenCalledOnce()
    const invalid = expect(read('0000000000000000')).rejects.toThrow('text before start_offset')
    const [valid] = await Promise.all([read(cursor.next_page_version), invalid])
    expect(valid.processing).toMatchObject({ cached_pages: [first], cloud_ocr_pages: 1 })
    expect(upload).toHaveBeenCalledTimes(2)
  } finally { await reader.dispose() }
})

it.each([3, 17])('resumes a locally recovered pending page before sending another page of a %i-page PDF', async (count) => {
  const reader = new DocumentReader()
  const file = annotatedPdf({ count, pages: [] })
  const run = { resume: await scope() }
  const local = localDocument.readLocalDocument
  let text = Array.from({ length: 1_600 }, (_, i) => String(i + 10_000)).join(', ')
  let recovered = false
  vi.spyOn(localDocument, 'readLocalDocument').mockImplementation(async (...args) => {
    const result = await local(...args)
    if (recovered) {
      for (const page of result.pages) page.text = text
    }
    return result
  })
  const upload = vi.fn(async () => ({ page_count: 1, pages: [{ index: 0, text: 'new page', finish_reason: 'stop' }] }))
  upload.mockRejectedValueOnce(new LlmError('No receipt', 'TIMEOUT'))
  const read = (pages: number[], cursor = {}) =>
    reader.read({}, file, { path: 'example.pdf', source: 'cloud', pages, ...cursor }, upload, undefined, run)
  try {
    expect((await read([1, 2])).processing.cloud_ocr_pages).toBeNull()
    recovered = true
    const initial = formatOcrPreview(await read([1]))
    const a = JSON.parse(initial.split('\n')[0]!) as { next_offset: number; next_page_version: string }
    expect(a.next_page_version).toMatch(/^[a-f0-9]{16}$/u)
    const cursor = { start_page: 1, start_offset: a.next_offset, start_page_version: a.next_page_version }
    const result = await read([1], cursor)
    expect(result.processing).toMatchObject({ cloud_ocr_pages: 0, pdf_order_check_pages: [1] })
    const rest = formatOcrPreview(result, cursor.start_offset, 1, cursor.start_page_version)
    expect(initial.split('Page 1\n')[1]! + rest.split('Page 1\n')[1]!).toBe(text)
    const original = text
    text = text.replaceAll(', ', ',')
    await expect(read([1, 3], cursor)).rejects.toThrow('text before start_offset')
    expect(upload).toHaveBeenCalledOnce()
    text = original
    const next = await read([1, 3], cursor)
    expect(next.processing).toMatchObject({ cloud_ocr_pages: 1, pdf_order_check_pages: [1] })
    expect(upload).toHaveBeenCalledTimes(2)
  } finally { await reader.dispose() }
})
