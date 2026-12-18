/** Exercise embedded pictures with local OCR and the durable attachment store. */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalAttachments from '@deepseek-ai/dsh-attachment-local'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createWordImages } from '../src/word-images.ts'

const sample = new URL('../../../llm/llm-qingclaw-account/tests/fixtures/local-ocr-text.png', import.meta.url)
const small = new URL('../../../llm/llm-deepseek/tests/fixtures/red.png', import.meta.url)

async function setup(attachments = false) {
  const ctx = new Context()
  const home = await mkdtemp(join(tmpdir(), 'word-image-batch-'))
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(home, { force: true, recursive: true })
  })
  if (attachments) await ctx.plugin(LocalAttachments, { dshHome: home })
  const controller = new AbortController()
  return { ctx, read: createWordImages(ctx), signal: controller.signal, controller, home }
}

function picture(id: number, data: Uint8Array, part = 'word/media/image' + String(id) + '.png') {
  return { id, part, size: data.length, read: vi.fn(async () => data) }
}

it('attaches only selected pictures in request order and deduplicates original bytes', async () => {
  const { signal, read } = await setup(true)
  const [red, ticket] = await Promise.all([readFile(small), readFile(sample)])
  const pictures = [picture(1, red), picture(2, ticket), picture(3, ticket), picture(4, red)]
  const result = await read({ signal }, pictures, [2, 1, 3], 'visual')
  expect(result.text).toContain('Attached in order: IMG-002, IMG-001.')
  expect(result.text).toContain('IMG-003 = IMG-002')
  expect(result.blocks.map(block => block.attachment.name)).toEqual(['IMG-002.png', 'IMG-001.png'])
  expect(result.processed).toEqual([2, 1, 3])
  expect(result.uncertain).toEqual([])
  expect(pictures[3]!.read).not.toHaveBeenCalled()
})

it('keeps the fifth selected image pending and records failed decodes separately', async () => {
  const { signal, read } = await setup(true)
  const red = await readFile(small)
  const bad = new Uint8Array([99])
  const pictures = [picture(1, red), picture(2, bad), picture(3, red), picture(4, bad, ''), picture(5, red)]
  const result = await read({ signal }, pictures, [1, 2, 3, 4, 5], 'visual')
  expect(result.processed).toEqual([1, 3])
  expect(result.uncertain).toEqual([2, 4])
  expect(result.text).toContain('beginning at IMG-005')
  expect(result.blocks).toHaveLength(1)
  expect(pictures[4]!.read).not.toHaveBeenCalled()
})

it('does not read bytes for invalid, unmounted, or already cancelled requests', async () => {
  const { signal, controller, read } = await setup()
  const one = picture(1, await readFile(sample))
  await expect(read({ signal }, [one], [1], 'visual')).rejects.toThrow('Image input is unavailable')
  for (const ids of [[], [0], [1, 1], [2], [1.5]]) {
    await expect(read({ signal }, [one], ids, 'ocr')).rejects.toThrow('distinct image numbers')
  }
  controller.abort(new Error('cancelled'))
  await expect(read({ signal }, [one], [1], 'ocr')).rejects.toThrow('cancelled')
  expect(one.read).not.toHaveBeenCalled()
})

it('propagates a failed source authorization and aborts before local recognition', async () => {
  const { signal, controller, read } = await setup()
  const one = picture(1, new Uint8Array([1]))
  one.read.mockRejectedValueOnce(new Error('access denied'))
  await expect(read({ signal }, [one], [1], 'ocr')).rejects.toThrow('access denied')
  one.read.mockImplementationOnce(async () => {
    controller.abort(new Error('reader stopped'))
    return new Uint8Array([1])
  })
  await expect(read({ signal }, [one], [1], 'ocr')).rejects.toThrow('reader stopped')
})

it('leaves unsupported parts, failed local OCR and unselected pictures unverified', async () => {
  const { signal, read } = await setup()
  const pictures = Array.from({ length: 9 }, (_, i) => picture(i + 1, new Uint8Array([9]), i === 0 ? undefined : ''))
  const result = await read({ signal }, pictures, pictures.map(p => p.id), 'ocr')
  expect(result.blocks).toEqual([])
  expect(result.processed).toEqual([])
  expect(result.uncertain).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  expect(result.text).toContain('beginning at IMG-009')
  expect(pictures[8]!.read).not.toHaveBeenCalled()
}, 30_000)

it.runIf(process.platform === 'darwin')('reads a real Word picture locally and reuses OCR only after rechecking the bytes', async () => {
  const { ctx, home, read, signal } = await setup()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('ocr'), { provider: 'mock', model: 'vision' }, { cwd: home })
  const picture1 = picture(1, await readFile(sample))
  const picture2 = picture(2, await readFile(sample))
  const first = await read({ signal, agent }, [picture1, picture2], [1, 2], 'ocr')
  expect(first.text).toContain('QINGCLAW OCR 7316')
  expect(first.text).toContain('IMG-002 = IMG-001')
  expect(first.blocks).toEqual([])
  expect(first.processed).toEqual([1, 2])
  expect(first.uncertain).toEqual([])
  const again = await read({ signal, agent }, [picture1, picture2], [1], 'ocr')
  expect(again.text).toContain('QINGCLAW OCR 7316')
  expect(picture1.read).toHaveBeenCalledTimes(2)
  picture1.read.mockResolvedValueOnce(Uint8Array.of(9))
  const updated = await read({ signal, agent }, [picture1], [1], 'ocr')
  expect(updated.text).not.toContain('QINGCLAW OCR 7316')
  expect(updated.uncertain).toEqual([1])
}, 100_000)

it.runIf(process.platform !== 'win32')('keeps uncertain amounts and truncated OCR out of the completed pictures', async () => {
  const { signal, read } = await setup()
  const account = await import('@qinglion/dsh-llm-qingclaw-account/document')
  const ocr = vi.spyOn(account, 'readLocalDocument')
  onTestFinished(() => { ocr.mockRestore() })
  const counts = { text_layer_pages: 0, local_ocr_pages: 1, cloud_ocr_pages: 0, unresolved_pages: [] }
  ocr.mockResolvedValueOnce({
    page_count: 1, processing: counts,
    pages: [{ index: 0, source: 'local_ocr', text: 'Amount 43.00', finish_reason: 'review', quality_reason: 'low_confidence' }],
  }).mockResolvedValueOnce({
    page_count: 1, processing: counts,
    pages: [{ index: 0, source: 'local_ocr', text: '支票'.repeat(4000), finish_reason: 'stop' }],
  })
  ocr.mockResolvedValueOnce({
    page_count: 1, processing: counts,
    pages: [{ index: 0, source: 'local_ocr', text: '', finish_reason: 'stop', quality: 'blank' }],
  })
  const images = [picture(1, Uint8Array.of(1)), picture(2, Uint8Array.of(1)), picture(3, Uint8Array.of(2)), picture(4, Uint8Array.of(3))]
  const result = await read({ signal }, images, [1, 2], 'ocr')
  expect(result.processed).toEqual([])
  expect(result.uncertain).toEqual([1, 2])
  expect(result.text).toContain('low_confidence')
  expect(result.text).toContain('Amount 43.00')
  expect(ocr).toHaveBeenCalledTimes(1)
  const long = await read({ signal }, images, [3], 'ocr')
  expect(long.text).toContain('partial OCR')
  expect(long.text.length).toBeLessThanOrEqual(7_500)
  expect(long.uncertain).toEqual([3])
  expect(long.processed).toEqual([])
  const blank = await read({ signal }, images, [4], 'ocr')
  expect(blank.uncertain).toEqual([4])
  expect(blank.processed).toEqual([])
})

it.runIf(process.platform !== 'win32')('preserves whole transcripts and points to the first unread selection on overflow', async () => {
  const { signal, read } = await setup()
  const account = await import('@qinglion/dsh-llm-qingclaw-account/document')
  const ocr = vi.spyOn(account, 'readLocalDocument')
  onTestFinished(() => { ocr.mockRestore() })
  ocr.mockResolvedValue({
    page_count: 1,
    processing: { text_layer_pages: 0, local_ocr_pages: 1, cloud_ocr_pages: 0, unresolved_pages: [] },
    pages: [{ index: 0, source: 'local_ocr', text: '支票'.repeat(2000), finish_reason: 'stop' }],
  })
  const images = [picture(1, Uint8Array.of(1)), picture(2, Uint8Array.of(2))]
  const result = await read({ signal }, images, [2, 1], 'ocr')
  expect(result.text).toContain('beginning at IMG-001')
  expect(result.processed).toEqual([2])
  expect(result.uncertain).toEqual([])
})

it.runIf(process.platform === 'win32')('uses the local Windows language pack for a printed receipt', async () => {
  const { read, signal } = await setup()
  const result = await read({ signal }, [picture(1, await readFile(sample))], [1], 'ocr')
  expect(result.text).toMatch(/7316/)
  expect(result.processed).toEqual([1])
  expect(result.blocks).toEqual([])
}, 40_000)

it('interrupts a queued image request without waiting for another session or opening the queued source', async () => {
  const { read, controller, signal } = await setup(true)
  const first = picture(1, await readFile(small))
  const later = picture(1, await readFile(sample))
  const held = Promise.withResolvers<Uint8Array>()
  const started = Promise.withResolvers<boolean>()
  first.read.mockImplementationOnce(async () => {
    started.resolve(true)
    return held.promise
  })
  const active = read({ signal: new AbortController().signal }, [first], [1], 'visual')
  await started.promise
  const next = read({ signal }, [later], [1], 'visual')
  controller.abort(new Error('Cancel pending OCR'))
  try {
    await expect(next).rejects.toThrow('Cancel pending OCR')
  } finally {
    held.resolve(await readFile(small))
    await active
  }
  expect(later.read).not.toHaveBeenCalled()
})
