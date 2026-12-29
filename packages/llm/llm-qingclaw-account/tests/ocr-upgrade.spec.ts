import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DocumentReader } from '../src/document-reader.ts'
import { PdfProgress } from '../src/ocr-resume.ts'
import type { OcrRun } from '../src/ocr-run.ts'
import { approveLegacyUpload } from '../src/ocr-upgrade.ts'
import { annotatedPdf } from './annotated-pdf.ts'

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'qc-ocr-upgrade-')) })
afterEach(async () => { await rm(dir, { force: true, recursive: true }) })

function exec(sql: string) {
  const db = new DatabaseSync(join(dir, 'resume-v1.sqlite'))
  try { db.exec(sql) } finally { db.close() }
}

const prior = JSON.stringify(['reader', 'v1'])
const scope = () => ({ dir, secret: Buffer.alloc(32, 1) })

async function legacy() {
  const bytes = annotatedPdf({ count: 3, pages: [] })
  const upload = vi.fn(async () => ({
    page_count: 1, pages: [{ index: 0, text: 'receipt', finish_reason: 'stop' }],
  }))
  const read = async (
    version: string | undefined, pages: number[], options: OcrRun = {}, source: 'cloud' | 'auto' | 'local' = 'cloud',
  ) => {
    const reader = new DocumentReader()
    try {
      return await reader.read({}, bytes, { path: 'example.pdf', source, pages }, upload,
        undefined, { resume: scope(), ...options }, version)
    } finally { await reader.dispose() }
  }
  upload.mockRejectedValueOnce(LlmError.fromFailure({ code: 'OCR_BILLING_PENDING', status: 502, message: 'No receipt' }))
  expect((await read(prior, [1, 3])).processing.pdf_order_check_pages).toEqual([1, 3])
  // A pre-index profile has only the encrypted progress rows.
  exec('DROP TABLE pdf_orders; DROP TABLE pdf_verified')
  upload.mockClear()
  return { read, upload }
}

it.each(['next', undefined])('holds unknown orders through repeated opens under %s', async (version) => {
  const { read, upload } = await legacy()
  const deny = vi.fn(async () => false)
  for (const source of ['auto', 'auto', 'cloud', 'cloud'] as const) {
    const result = await read(version, [1, 3], { approveLegacyUpload: deny }, source)
    expect(result.processing.pdf_order_check_pages).toEqual([1, 3])
    expect(result.pages.map(page => page.text)).toEqual(['Page 1', 'Page 3'])
  }
  expect(deny).toHaveBeenCalledTimes(2)
  expect((await read(prior, [1])).processing.pdf_order_check_pages).toEqual([1])
  expect(upload).not.toHaveBeenCalled()
})

it('indexes a declared historical version on the first read and never offers to rebill its protected pages', async () => {
  const { read, upload } = await legacy()
  const approve = vi.fn(async () => true)
  const result = await read('next', [1, 2, 3], { previousCapabilities: [prior], approveLegacyUpload: approve })
  expect(result.processing.pdf_order_check_pages).toEqual([1, 3])
  expect(result.pages.map(page => page.text)).toEqual(['Page 1', 'receipt', 'Page 3'])
  expect((await read(undefined, [3])).processing.pdf_order_check_pages).toEqual([3])
  expect(approve).not.toHaveBeenCalled()
  expect(upload).toHaveBeenCalledOnce()
})

it('limits explicit approval to this read and preserves local access', async () => {
  const { read, upload } = await legacy()
  const approve = vi.fn(async () => true)
  await read('next', [2], { approveLegacyUpload: approve }, 'local')
  expect(approve).not.toHaveBeenCalled()
  expect((await read('next', [2], { approveLegacyUpload: approve })).pages[0]?.text).toBe('receipt')
  expect(approve).toHaveBeenCalledWith([2], expect.any(AbortSignal))
  expect((await read('next', [3])).processing.pdf_order_check_pages).toEqual([3])
  expect(upload).toHaveBeenCalledOnce()
})

it('excludes earlier documents from new sessions and expires old records without extending retention', async () => {
  const { read, upload } = await legacy()
  exec('UPDATE progress SET updated=updated-100000')
  const resume = { dir, secret: Buffer.alloc(32, 2), sessionCreatedAt: Date.now() - 1 }
  await read('next', [1], { resume })
  expect(upload).toHaveBeenCalledOnce()
  expect((await read('next', [1])).processing.pdf_order_check_pages).toEqual([1])
  exec('UPDATE progress SET updated=0')
  await read('next', [1])
  expect(upload).toHaveBeenCalledTimes(2)
})

it('rechecks legacy writes inside the upload transaction and fails closed on orphaned pages', async () => {
  const old = (await PdfProgress.open(scope(), 'old'))!
  const stale = (await PdfProgress.open({ ...scope(), orderKey: 'base' }, 'next'))!
  try {
    expect(stale.legacyReview).toBeUndefined()
    const pending = new Map([['[0]', { id: 'old-order', indexes: [0] }]])
    old.save(3, pending)
    expect(() => { stale.save(0, new Map([['[]', { id: 'whole', indexes: [] }]])) }).toThrow('Failed to save PDF progress')
    expect(() => { stale.save(3, pending) }).toThrow('Failed to save PDF progress')
    exec('UPDATE progress SET slot=0 WHERE slot=-1')
    expect(() => { stale.save(3, pending) }).toThrow('Failed to save PDF progress')
  } finally {
    stale.close()
    old.close()
  }
})

it('requires a single matching, non-custom approval from a live question service', async () => {
  const ctx = new Context()
  const agent = { session: { id: 'active' } } as NonNullable<ToolExecution['agent']>
  const controller = new AbortController()
  const pages = [...Array.from({ length: 16 }, (_, index) => index + 1), 20]
  const confirm = () => approveLegacyUpload(ctx, agent, 'example.pdf', pages, controller.signal)
  try {
    expect(await confirm()).toBe(false)
    const answer = { id: 'qingclaw-pdf-order-check', selected: ['确认本次上传并计费'] }
    const ask = vi.fn()
    ctx.provide('userQuestions', { ask })
    for (const answers of [[], [answer, answer], [{ ...answer, id: 'other' }], [{ ...answer, custom: 'yes' }]]) {
      ask.mockResolvedValueOnce({ answers })
      expect(await confirm()).toBe(false)
    }
    ask.mockRejectedValueOnce(new Error('closed'))
    expect(await confirm()).toBe(false)
    ask.mockResolvedValueOnce({ answers: [answer] })
    expect(await confirm()).toBe(true)
    expect(ask.mock.lastCall?.[0]).toMatchObject({
      questions: [{ detail: 'example.pdf · 共 17 页（1–16, 20）。旧版可能已识别这些页面，请先核对用量明细。继续上传可能再次扣费，拒绝后只保留本地结果。' }],
    })
    controller.abort()
    await expect(confirm()).rejects.toMatchObject({ name: 'AbortError' })
  } finally { await ctx.fiber.dispose() }
})

it('separates completed and pending legacy pages across multiple capability changes', async () => {
  const { read, upload } = await legacy()
  await read(prior, [2])
  exec('DROP TABLE pdf_orders; DROP TABLE pdf_verified')
  upload.mockClear()
  const decline = vi.fn(async () => false)
  const result = await read('next', [1, 2, 3], { previousCapabilities: [prior], approveLegacyUpload: decline })
  expect(decline).toHaveBeenCalledWith([2], expect.any(AbortSignal))
  expect(result.processing.pdf_order_check_pages).toEqual([1, 2, 3])
  expect((await read(undefined, [2])).processing.pdf_order_check_pages).toEqual([2])
  expect((await read(prior, [2])).processing.cached_pages).toEqual([2])
  expect(upload).not.toHaveBeenCalled()
  const approved = await read('next', [1, 2, 3], { approveLegacyUpload: async () => true })
  expect(approved.processing.pdf_order_check_pages).toEqual([1, 3])
  expect(approved.pages.map(page => page.text)).toEqual(['Page 1', 'receipt', 'Page 3'])
  expect(upload).toHaveBeenCalledOnce()
})

it('retains the legacy page guard when an automatic read follows an exact cloud restore', async () => {
  const { read, upload } = await legacy()
  expect((await read(prior, [1])).processing.pdf_order_check_pages).toEqual([1])
  const result = await read('next', [1, 2, 3], {}, 'auto')
  expect(result.processing.pdf_order_check_pages).toEqual([1, 3])
  expect(upload).not.toHaveBeenCalled()
})
