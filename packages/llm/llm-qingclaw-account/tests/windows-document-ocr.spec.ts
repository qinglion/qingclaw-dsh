/** Simulated Windows worker, including page selection, system checks and cancellation. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readLocalDocument } from '../src/local-document.ts'
import * as localPdf from '../src/local-pdf.ts'
import { recognizeWindowsPages } from '../src/windows-document-ocr.ts'

type Reply = string | Error
const native = vi.hoisted(() => ({
  launch: vi.fn<(command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => void>(),
  write: vi.fn<(bytes: Uint8Array) => Reply | undefined>(),
  stop: vi.fn<(signal: string) => void>(),
}))

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile(
    command: string, args: string[], options: { env: NodeJS.ProcessEnv },
    done: (error: Error | null, stdout: string, stderr: string) => void,
  ) {
    native.launch(command, args, options)
    return {
      stdin: {
        on: vi.fn(),
        end(bytes: Uint8Array) {
          const reply = native.write(bytes)
          if (reply instanceof Error) done(reply, '', reply.message)
          else if (reply !== undefined) done(null, reply, '')
        },
      },
      kill(signal: string) {
        native.stop(signal)
        done(new Error('Worker stopped'), '', '')
      },
    }
  },
}))

const bytes = Buffer.from('private document content')
const indexes = Array.from({ length: 17 }, (_, index) => index)

describe('Windows document OCR', () => {
  beforeEach(() => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.stubEnv('SystemRoot', 'C:\\Windows')
    vi.stubEnv('QINGCLAW_TEST_SECRET', 'private credential')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    native.launch.mockReset()
    native.write.mockReset()
    native.stop.mockReset()
  })

  it('keeps source text, sends only pending indexes to the local reader and flags an empty transcript for review', async () => {
    vi.spyOn(localPdf, 'readPdfText').mockResolvedValueOnce([
      { text: '本地文字层', needsOcr: false },
      { text: '页眉', needsOcr: true },
      { text: '', needsOcr: true },
      { text: '', needsOcr: true },
      { text: '', needsOcr: true },
    ])
    native.write.mockReturnValueOnce(JSON.stringify([
      { index: 3, text: '页 眉' }, { index: 4, text: '合同 7316' },
      { index: 5, text: null }, { index: 8, text: '' },
    ]))
    const doc = await readLocalDocument(bytes, 'private-name.pdf', undefined, { indexes: [0, 3, 4, 5, 8] })
    expect(doc.processing).toMatchObject({
      text_layer_pages: 1, local_ocr_pages: 2, cloud_ocr_pages: 0, unresolved_pages: [4, 6, 9], review_pages: [4, 9],
    })
    expect(doc.pages).toMatchObject([
      { index: 0, source: 'text_layer' },
      { index: 3, text_layer: '页眉', quality_reason: 'only_text_layer' },
      { index: 4, text: '合同 7316', source: 'local_ocr', finish_reason: 'stop' },
      { index: 5, source: 'unresolved' },
      { index: 8, quality_reason: 'empty_text' },
    ])
    expect(native.write).toHaveBeenCalledWith(bytes)
    expect(native.launch).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      expect.arrayContaining(['-NoProfile', '-NonInteractive']),
      expect.anything(),
    )
    expect(native.launch.mock.calls[0]?.[2]).toMatchObject({ env: { QC_OCR_KIND: 'pdf', QC_OCR_INDEXES: '3,4,5,8' } })
    expect(JSON.stringify(native.launch.mock.calls)).not.toContain('private')
  })

  it('skips the native worker when the PDF only needs embedded text', async () => {
    vi.spyOn(localPdf, 'readPdfText').mockResolvedValueOnce([{ text: '无需识别', needsOcr: false }])
    expect((await readLocalDocument(bytes, 'file.pdf')).processing.text_layer_pages).toBe(1)
    expect(native.launch).not.toHaveBeenCalled()
  })

  it.each([
    [41, 'Chinese OCR language pack'],
    [42, 'Chinese text and number test'],
    ['ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'output limit'],
  ] as const)('stops after a system check failure (%s) and never echoes native stderr', async (code, expected) => {
    vi.spyOn(localPdf, 'readPdfText').mockResolvedValueOnce(indexes.map(() => ({ text: '', needsOcr: true })))
    native.write.mockReturnValueOnce(Object.assign(new Error('private error'), { code }))
    const doc = await readLocalDocument(bytes, 'private.pdf')
    expect(doc.note).toContain(expected)
    expect(doc.note).not.toContain('private')
    expect(doc.processing.unresolved_pages).toHaveLength(17)
    expect(native.launch).toHaveBeenCalledTimes(1)
  })

  it('preserves completed batches around a timeout and limits total output across workers', async () => {
    const first = JSON.stringify(indexes.slice(0, 8).map(index => ({ index, text: '合同' })))
    native.write.mockReturnValueOnce(first)
      .mockReturnValueOnce(Object.assign(new Error('timed out'), { killed: true }))
      .mockReturnValueOnce('[{"index":16,"text":"附件"}]')
    const result = await recognizeWindowsPages(bytes, indexes, 'pdf')
    expect(result).toEqual([...Array.from({ length: 8 }, () => ({ text: '合同' })), ...Array<null>(8).fill(null), { text: '附件' }])
    expect(native.launch.mock.calls[1]?.[2]).toMatchObject({ maxBuffer: 16 * 1024 * 1024 - Buffer.byteLength(first) })
  })

  it.each(['private', '[]', '[{}]', '[{"index":1,"text":"private"}]', '[{"index":0,"text":false}]'])(
    'rejects malformed or mismatched page output (%s)', async (reply) => {
      native.write.mockReturnValueOnce(reply)
      const result = await readLocalDocument(bytes, 'private.png')
      expect(result.processing.unresolved_pages).toEqual([1])
      expect(result.note).toMatch(/^Windows OCR returned /)
      expect(result.note).not.toContain('private')
    },
  )

  it('terminates a running worker when cancelled and never launches another batch', async () => {
    const controller = new AbortController()
    const pending = recognizeWindowsPages(bytes, indexes, 'pdf', controller.signal)
    controller.abort(new Error('cancelled'))
    await expect(pending).rejects.toThrow('cancelled')
    expect(native.stop).toHaveBeenCalledWith('SIGKILL')
    expect(native.launch).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid selectors and pre-cancelled requests before launching a worker', async () => {
    await expect(recognizeWindowsPages(bytes, [1], 'image')).rejects.toThrow('page index')
    await expect(recognizeWindowsPages(bytes, [-1], 'pdf')).rejects.toThrow('page index')
    await expect(recognizeWindowsPages(bytes, [0], 'pdf', AbortSignal.abort(new Error('cancelled')))).rejects.toThrow('cancelled')
    expect(native.launch).not.toHaveBeenCalled()
  })
})
