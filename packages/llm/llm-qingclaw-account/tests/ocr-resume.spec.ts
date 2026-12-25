import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PdfProgress, resumeScope } from '../src/ocr-resume.ts'
import { DocumentReader } from '../src/document-reader.ts'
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
