import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PdfProgress, resumeScope } from '../src/ocr-resume.ts'
import { DocumentReader } from '../src/document-reader.ts'
import * as largePdf from '../src/large-pdf.ts'
import * as localPdf from '../src/local-pdf.ts'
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
  expect(restored.pending.get('[3]')?.id).toBe('paid')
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

it('stops resending a conflicted order even in a new process scope', async () => {
  const { LlmError } = await import('@deepseek-ai/dsh-llm')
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
      signal?.throwIfAborted()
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

it.each([2, 17])('keeps the original order retryable after a cancelled selection and a narrower read (%i pages)', async (count) => {
  const reader = new DocumentReader()
  const owner = {}
  const data = annotatedPdf({ count, pages: [] })
  const run = { resume: await scope() }
  const controller = new AbortController()
  const orders: string[] = []
  const upload = async (_bytes: Uint8Array, _signal?: AbortSignal, _pages?: readonly number[], id?: string) => {
    if (!id) throw new Error('Missing PDF order')
    orders.push(id)
    if (orders.length === 1) controller.abort()
    return { page_count: 2, pages: [0, 1].map(index => ({ index, text: 'recognized', finish_reason: 'stop' })) }
  }
  const read = (pages: number[], signal?: AbortSignal) =>
    reader.read(owner, data, { path: 'case.pdf', source: 'cloud', pages }, upload, signal, run)
  try {
    await expect(read([1, 2], controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect((await read([1])).pages[0]?.text).toBe('Page 1')
    expect(orders).toHaveLength(1)
    const resumed = await read([1, 2])
    expect(resumed.processing.cloud_ocr_pages).toBe(2)
    expect(resumed.note).toBeUndefined()
    expect((await read([1, 2])).processing.cached_pages).toEqual([1, 2])
    expect(orders).toEqual([orders[0], orders[0]])
  } finally {
    await reader.dispose()
  }
})

it.each([2, 17])('rechecks cloud eligibility after local preflight prevented an upload (%i pages)', async (count) => {
  const reader = new DocumentReader()
  const owner = {}
  const data = annotatedPdf({ count, pages: [] })
  const run = { resume: await scope(), runtime: 'test-runtime' }
  vi.spyOn(largePdf, 'inspectPdfUpload').mockResolvedValue(1).mockResolvedValueOnce(2)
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
