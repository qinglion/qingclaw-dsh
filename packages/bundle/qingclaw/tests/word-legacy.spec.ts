/** Private staging and cancellation of legacy Word reads. */
import { readFile } from 'node:fs/promises'
import * as workerThreads from 'node:worker_threads'
import { discoverRuntime } from '@deepseek-ai/libreoffice-kit'
import { expect, it, vi } from 'vitest'
import { withLegacyWord } from '../src/word-legacy.ts'
import { parseWordPreview, type WordSource } from '../src/word-preview.ts'
import { formatWord } from '../src/word-format-engine.ts'

const runtime = await discoverRuntime().catch((error: unknown) => {
  if (error instanceof Error && 'code' in error && error.code === 'unavailable') return undefined
  throw error
})

it.skipIf(!runtime)('uses the packaged local engine to read and format a genuine binary DOC without altering the source', async () => {
  const fixture = new URL('../../../../apps/web/tests/fixtures/office/preview.doc', import.meta.url)
  const bytes = await readFile(fixture)
  const signal = new AbortController().signal
  const source = { size: bytes.length, read: async (offset: number, length: number) => bytes.subarray(offset, offset + length) }
  const closed = await withLegacyWord(source, signal, async (docx) => {
    const { lines } = await parseWordPreview(docx, signal)
    expect(lines.join('\n')).toContain('Office preview 中文文档')
    const result = await formatWord(docx, { rules: [{ bold: true }] }, signal)
    expect(result.paragraphs).toBeGreaterThan(0)
    return docx
  })
  await expect(closed.read(0, 1)).rejects.toThrow()
  expect(bytes.equals(await readFile(fixture))).toBe(true)
}, 60_000)

it('interrupts a large source in the first byte window and never invokes the document consumer', async () => {
  const stop = new AbortController()
  const read = vi.fn(async (_offset: number, length: number) => {
    stop.abort(new Error('Stop staging'))
    return new Uint8Array(length)
  })
  const run = vi.fn(async (_source: WordSource) => 1)
  await expect(withLegacyWord({ size: 55 * 1024 * 1024, read }, stop.signal, run)).rejects.toThrow('Stop staging')
  expect(read).toHaveBeenCalledExactlyOnceWith(0, 1024 * 1024)
  expect(run).not.toHaveBeenCalled()
})

it('reports partial source reads before starting a conversion', async () => {
  const run = vi.fn(async (_source: WordSource) => 1)
  const source = { size: 1024, read: async () => new Uint8Array(512) }
  await expect(withLegacyWord(source, new AbortController().signal, run)).rejects.toThrow('changed')
  expect(run).not.toHaveBeenCalled()
})

it('queues DOC conversions, cancels waiting reads and releases the next caller after a staging failure', async () => {
  const { locks } = workerThreads as typeof workerThreads & {
    locks: { query(): Promise<{ pending: { name: string }[] }> }
  }
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<Uint8Array>()
  const signal = new AbortController().signal
  const run = vi.fn(async (_source: WordSource) => 1)
  const first = withLegacyWord({ size: 1, read() { entered.resolve(undefined); return release.promise } }, signal, run)
  await entered.promise
  const stop = new AbortController()
  const read = vi.fn(async () => new Uint8Array(0))
  const cancelled = withLegacyWord({ size: 1, read }, stop.signal, run)
  const next = withLegacyWord({ size: 1, read }, signal, run)
  try {
    const { pending } = await locks.query()
    expect(pending.filter(lock => lock.name === 'qingclaw.word.legacy-conversion').length).toBeGreaterThanOrEqual(2)
    stop.abort(new Error('Cancelled in queue'))
    await expect(cancelled).rejects.toThrow('Cancelled in queue')
    expect(read).not.toHaveBeenCalled()
  } finally {
    release.resolve(new Uint8Array(0))
    await Promise.allSettled([first, cancelled, next])
  }
  await expect(first).rejects.toThrow('changed')
  await expect(next).rejects.toThrow('changed')
  expect(read).toHaveBeenCalledExactlyOnceWith(0, 1)
  expect(run).not.toHaveBeenCalled()
})
