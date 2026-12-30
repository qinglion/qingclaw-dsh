import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DocumentReader } from '../src/document-reader.ts'
import * as localDocument from '../src/local-document.ts'
import { submitPdfOrder, type PendingBatch } from '../src/pdf-batches.ts'
import { PdfProgress } from '../src/ocr-resume.ts'
import { annotatedPdf } from './annotated-pdf.ts'

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'qc-ocr-orders-')) })
afterEach(async () => { await rm(dir, { force: true, recursive: true }) })

function scope(identity = 1) {
  return { dir, secret: Buffer.alloc(32, identity) }
}

function pendingSettlement() {
  return LlmError.fromFailure({ code: 'OCR_BILLING_PENDING', status: 502, message: 'No receipt' })
}

function scenario(count = 3) {
  const data = annotatedPdf({ count, pages: [] })
  const upload = vi.fn(async (_bytes: Uint8Array, _signal?: AbortSignal, _pages?: readonly number[], _id?: string) =>
    ({ page_count: 1, pages: [{ index: 0, text: 'verified', finish_reason: 'stop' }] }))
  const read = async (version?: string, pages?: number[], identity = 1, quality: 'fast' | 'accurate' = 'fast') => {
    const reader = new DocumentReader()
    const args = { path: 'example.pdf', source: 'cloud' as const, ...(pages ? { pages } : {}), quality }
    try { return await reader.read({}, data, args, upload, undefined, { resume: scope(identity) }, version) }
    finally { await reader.dispose() }
  }
  return { upload, read }
}

it.each([[undefined, 'A'], ['A', undefined], ['A', 'B']])(
  'keeps held pages local after a capability change from %s to %s', async (first, next) => {
    const { upload, read } = scenario()
    upload.mockRejectedValueOnce(pendingSettlement())
    expect((await read(first, [1, 3])).processing.pdf_order_check_pages).toEqual([1, 3])
    const mixed = await read(next)
    expect(mixed.processing).toMatchObject({ cloud_ocr_pages: 1, pdf_order_check_pages: [1, 3] })
    expect(mixed.pages.map(page => page.text)).toEqual(['Page 1', 'verified', 'Page 3'])
    expect((await read(next, [1, 2])).processing).toMatchObject({ cached_pages: [2], pdf_order_check_pages: [1] })
    expect(upload).toHaveBeenCalledTimes(2)
  })

it('blocks a narrower order after an interrupted whole upload and isolates accounts and settings', async () => {
  const { upload, read } = scenario()
  upload.mockRejectedValueOnce(pendingSettlement())
  expect((await read('A')).processing.pdf_order_check_pages).toEqual([1, 2, 3])
  expect((await read(undefined, [2])).processing.pdf_order_check_pages).toEqual([2])
  expect(upload).toHaveBeenCalledOnce()
  await read('B', [2], 2)
  await read('B', [2], 1, 'accurate')
  expect(upload).toHaveBeenCalledTimes(3)
})

it.each([3, 19])('retries only the original version and never shares settled text on a %i-page PDF', async (count) => {
  const { upload, read } = scenario(count)
  upload.mockRejectedValueOnce(new LlmError('No receipt', 'TIMEOUT'))
  await read('A', [count])
  expect((await read('B', [count])).processing.pdf_order_check_pages).toEqual([count])
  expect(upload).toHaveBeenCalledOnce()
  await read('A', [count])
  expect(upload.mock.calls[0]?.[3]).toBeTruthy()
  expect(upload.mock.calls[1]?.[3]).toBe(upload.mock.calls[0]?.[3])
  expect((await read('B', [count])).processing.cloud_ocr_pages).toBe(1)
  expect(upload).toHaveBeenCalledTimes(3)
})

it('rejects a second capability while the original order is active', async () => {
  const { upload, read } = scenario()
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  upload.mockImplementationOnce(async () => {
    started.resolve(undefined)
    await release.promise
    return { page_count: 1, pages: [{ index: 0, text: 'A', finish_reason: 'stop' }] }
  })
  const first = read('A', [1])
  try {
    await started.promise
    await expect(read('B', [1])).rejects.toMatchObject({ code: 'OCR_CONCURRENT_READER' })
    expect(upload).toHaveBeenCalledOnce()
  } finally {
    release.resolve(undefined)
    await first
  }
})

function exec(sql: string) {
  const db = new DatabaseSync(join(dir, 'resume-v1.sqlite'))
  try { db.exec(sql) } finally { db.close() }
}

const blocked = new Map([['[1]', { id: 'legacy', indexes: [1], blocked: true as const }]])

it('finds an old unversioned journal and indexes old versioned orders after exact restoration', async () => {
  const current = { ...scope(), orderKey: 'base' }
  for (const key of ['base', 'A']) {
    const old = (await PdfProgress.open(scope(), key))!
    old.save(3, blocked)
    old.close()
  }
  const exact = (await PdfProgress.open(current, 'A'))!
  expect(exact.pending.get('[1]')?.id).toBe('legacy')
  expect(exact.otherOrders).toEqual([{ indexes: [1] }])
  exact.close()
  const next = (await PdfProgress.open(current, 'B'))!
  expect(next.otherOrders).toEqual([{ indexes: [1] }, { indexes: [1] }])
  expect(next.pending.size).toBe(0)
  next.close()
  exec('UPDATE progress SET updated=0')
  const expired = (await PdfProgress.open(current, 'B'))!
  expect(expired.otherOrders).toEqual([])
  expired.close()
})

it('rolls back the pre-upload checkpoint if recording the guard fails', async () => {
  const { upload, read } = scenario()
  const init = (await PdfProgress.open(scope(), 'init'))!
  init.close()
  exec("CREATE TRIGGER broken BEFORE INSERT ON pdf_orders BEGIN SELECT RAISE(ABORT, 'guard failed'); END")
  expect((await read('A', [2])).processing.pdf_order_check_pages).toBeUndefined()
  const db = new DatabaseSync(join(dir, 'resume-v1.sqlite'))
  try {
    expect(db.prepare('SELECT count(*) AS n FROM progress').get()?.n).toBe(0)
    expect(db.prepare('SELECT count(*) AS n FROM pdf_orders').get()?.n).toBe(0)
  } finally { db.close() }
  expect(upload).not.toHaveBeenCalled()
  exec('DROP TRIGGER broken')
  await read('A', [2])
  expect(upload).toHaveBeenCalledOnce()
})

it.each([{ pages: undefined }, { pages: [1, 3] }])(
  'never journals an unsent order during auto-mode local recovery with pages $pages', async ({ pages }) => {
    const data = annotatedPdf({ count: 3, pages: [] })
    const count = pages?.length ?? 3
    const upload = vi.fn(async () => ({
      page_count: count, pages: Array.from({ length: count }, (_, index) => ({ index, text: 'verified', finish_reason: 'stop' })),
    }))
    const read = async () => {
      const reader = new DocumentReader()
      const args = { path: 'example.pdf', source: 'auto' as const, ...(pages ? { pages } : {}) }
      try { return await reader.read({}, data, args, upload, undefined, { resume: scope() }, 'A') }
      finally { await reader.dispose() }
    }
    const local = localDocument.readLocalDocument
    const fallback = vi.spyOn(localDocument, 'readLocalDocument').mockImplementation(async (...args) => {
      const result = await local(...args)
      for (const page of result.pages) page.finish_reason = 'review'
      result.processing.unresolved_pages = result.pages.map(page => page.index + 1)
      return result
    })
    const save = vi.spyOn(PdfProgress.prototype, 'save').mockImplementationOnce(() => { throw new Error('Disk full') })
    try {
      const first = await read()
      expect(upload).not.toHaveBeenCalled()
      expect(save).toHaveBeenCalledTimes(2)
      expect(first.processing.unresolved_pages).toEqual(pages ?? [1, 2, 3])
      expect((await read()).processing.cloud_ocr_pages).toBe(count)
      expect(upload).toHaveBeenCalledOnce()
      expect(first.processing.pdf_order_check_pages).toBeUndefined()
    } finally {
      save.mockRestore()
      fallback.mockRestore()
    }
  })

it('preserves a previous retryable order when the new checkpoint fails before dispatch', async () => {
  const prior: PendingBatch = { id: 'existing', indexes: [0], retryable: true }
  const pending = new Map([['[0]', prior]])
  const submit = vi.fn(async () => ({}))
  await expect(submitPdfOrder(pending, [0], () => { throw new Error('Disk full') }, submit)).rejects.toThrow('Disk full')
  expect(submit).not.toHaveBeenCalled()
  expect(pending.get('[0]')).toBe(prior)
  await submitPdfOrder(pending, [0], () => {}, submit)
  expect(submit).toHaveBeenCalledWith(prior.id)
})

it('retains the stop when saving a pending settlement fails after dispatch', async () => {
  const pending = new Map<string, PendingBatch>()
  const submit = vi.fn(async (_id: string) => { throw pendingSettlement() })
  const checkpoint = () => { if (submit.mock.calls.length) throw new Error('Disk full') }
  await expect(submitPdfOrder(pending, [0], checkpoint, submit)).rejects.toThrow('Disk full')
  expect(pending.get('[0]')).toMatchObject({ id: submit.mock.calls[0]?.[0], blocked: true, interrupted: true })
  await expect(submitPdfOrder(pending, [0], checkpoint, submit)).rejects.toMatchObject({ code: 'HTTP_409' })
  expect(submit).toHaveBeenCalledOnce()
})

it('only advises checking an order when a batch was reserved', async () => {
  const { upload, read } = scenario(17)
  const save = vi.spyOn(PdfProgress.prototype, 'save').mockImplementationOnce(() => { throw new Error('Disk full') })
  try {
    const stopped = await read('A', [17])
    expect(upload).not.toHaveBeenCalled()
    expect(stopped.processing.cloud_ocr_pages).toBeNull()
    expect(stopped.note).toContain('Cloud OCR stopped')
    expect(stopped.note).not.toContain('Check order status')
    upload.mockRejectedValueOnce(new LlmError('No receipt', 'TIMEOUT'))
    const submitted = await read('A', [17])
    expect(submitted.processing.pdf_order_check_pages).toEqual([17])
    expect(submitted.note).toContain('Check order status')
    expect(upload).toHaveBeenCalledOnce()
  } finally { save.mockRestore() }
})

it('checks new orders again inside the checkpoint transaction', async () => {
  const current = { ...scope(), orderKey: 'base' }
  const first = (await PdfProgress.open(current, 'A'))!
  const stale = (await PdfProgress.open(current, 'B'))!
  try {
    first.save(3, blocked)
    expect(() => { stale.save(3, blocked) }).toThrow('Failed to save PDF progress')
    expect(() => { stale.save(3, new Map([['[]', { id: 'whole', indexes: [] }]])) }).toThrow('Failed to save PDF progress')
    stale.save(3, new Map([['[0]', { id: 'different', indexes: [0] }]]))
  } finally {
    first.close()
    stale.close()
  }
  const check = (await PdfProgress.open(current, 'base'))!
  expect(check.otherOrders.map(order => order.indexes[0]).sort()).toEqual([0, 1])
  check.close()
})

it('stops before uploading when the index no longer authenticates against its header', async () => {
  const { upload, read } = scenario()
  upload.mockRejectedValueOnce(new LlmError('No receipt', 'HTTP_409'))
  await read('A', [1])
  exec('UPDATE pdf_orders SET data=zeroblob(32)')
  await expect(read('B', [1])).rejects.toMatchObject({ code: 'OCR_PROGRESS' })
  expect(upload).toHaveBeenCalledOnce()
})

it('does not queue a fresh version behind an active large upload in the same reader', async () => {
  const reader = new DocumentReader()
  const data = annotatedPdf({ count: 19, pages: [] })
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const upload = vi.fn(async () => {
    started.resolve(undefined)
    await release.promise
    return { page_count: 1, pages: [{ index: 0, text: 'first', finish_reason: 'stop' }] }
  })
  const read = (version: string) => reader.read({}, data, { path: 'example.pdf', source: 'cloud', pages: [18] },
    upload, undefined, { resume: scope() }, version)
  try {
    const first = read('A')
    await started.promise
    const next = expect(read('B')).rejects.toMatchObject({ code: 'OCR_CONCURRENT_READER' })
    release.resolve(undefined)
    await Promise.all([first, next])
    expect(upload).toHaveBeenCalledOnce()
  } finally {
    release.resolve(undefined)
    await reader.dispose()
  }
})

it.each([-1, 0])('rejects a damaged legacy journal before switching capability when slot %i is missing', async (slot) => {
  const { upload, read } = scenario()
  await read(undefined, [1])
  upload.mockRejectedValueOnce(pendingSettlement())
  await read(undefined, [2])
  expect(upload).toHaveBeenCalledTimes(2)
  const db = new DatabaseSync(join(dir, 'resume-v1.sqlite'))
  try {
    expect(db.prepare('DELETE FROM progress WHERE slot=?').run(slot).changes).toBe(1)
  } finally { db.close() }
  await expect(read('B', [2])).rejects.toMatchObject({ code: 'OCR_PROGRESS' })
  expect(upload).toHaveBeenCalledTimes(2)
})

it('rejects an order range whose original journal disappeared', async () => {
  const { upload, read } = scenario()
  upload.mockRejectedValueOnce(pendingSettlement())
  await read('A', [2])
  exec('DELETE FROM progress WHERE slot=-1')
  await expect(read('B', [2])).rejects.toMatchObject({ code: 'OCR_PROGRESS' })
  expect(upload).toHaveBeenCalledOnce()
})

it('rolls back a cancelled order before dispatch but keeps a durable stop once a PDF may have been sent', async () => {
  const orders = new Map<string, PendingBatch>()
  const origin = 'https://gateway.test'
  const checkpoint = vi.fn(() => JSON.stringify([...orders]))
  const cancelled = new DOMException('Closed', 'AbortError')
  await expect(submitPdfOrder(orders, [2], checkpoint, async () => { throw cancelled }, origin)).rejects.toBe(cancelled)
  expect(orders.size).toBe(0)
  expect(checkpoint.mock.results.at(-1)?.value).toBe('[]')
  await expect(submitPdfOrder(orders, [2], checkpoint, async (_id, attempt) => {
    if (!attempt) throw new Error('Missing receipt context')
    attempt.sent = true
    throw cancelled
  }, origin)).rejects.toBe(cancelled)
  expect(orders.get('[2]')).toMatchObject({ recovery: { origin }, interrupted: true, blocked: true })
  expect(orders.get('[2]')?.recovery).not.toHaveProperty('sent')
  const retry = vi.fn()
  await expect(submitPdfOrder(orders, [2], checkpoint, retry, origin)).rejects.toMatchObject({ code: 'HTTP_409' })
  expect(retry).not.toHaveBeenCalled()
})
