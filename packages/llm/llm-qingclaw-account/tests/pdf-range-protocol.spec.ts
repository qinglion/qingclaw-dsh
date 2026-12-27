/** Exercise the bounded range protocol without a Python installation. */
import { EventEmitter } from 'node:events'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FsError } from '@deepseek-ai/dsh-fs'
import { MediaArgumentError } from '../src/media.ts'
import { PdfParserError, pythonPdf } from '../src/pdf-range-python.ts'

const start = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: start,
}))

afterEach(() => {
  vi.restoreAllMocks()
  start.mockReset()
})

function request() {
  const controller = new AbortController()
  const read = vi.fn(async (_offset: number, length: number) => new Uint8Array(length))
  return {
    controller,
    options: {
      runtime: resolve('test-runtime'), size: 12, windowBytes: 6, batchBytes: 3, maxPages: 4, readBytes: 4,
      signal: controller.signal, read,
    },
  }
}

/** Deliver a transcript asynchronously, then report process closure. */
function worker(lines: string[], code = 0) {
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdout, stdin, pid: 1, kill: vi.fn() })
  const finished = vi.fn()
  child.once('close', finished)
  start.mockImplementationOnce(() => {
    queueMicrotask(() => {
      stdout.end(lines.join('\n'))
      child.emit('close', code)
    })
    return child
  })
  return { child, finished }
}

describe('desktop PDF range protocol', () => {
  it('rejects a mixed selection and inspection before starting a process', async () => {
    const { options } = request()
    await expect(pythonPdf({ ...options, inspect: 'whole' }, [0])).rejects.toThrow('Inspect only')
    expect(start).not.toHaveBeenCalled()
  })

  it.each(['win32', 'darwin'] as const)('uses the bundled interpreter and isolated environment on %s', async (platform) => {
    const { options } = request()
    worker(['n 1'])
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
    await expect(pythonPdf(options, [])).resolves.toEqual({ count: 1 })
    const executable = platform === 'win32' ? 'python.exe' : 'bin/python3'
    expect(start).toHaveBeenCalledWith(
      join(options.runtime, 'dependencies/python', executable),
      expect.arrayContaining(['-I', '-B', '-u', '-c']),
      expect.objectContaining({ cwd: options.runtime, env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot } }),
    )
  })

  it.each([
    ['non-integer offset', 'r 0.1 1'],
    ['non-integer length', 'r 0 1.5'],
    ['negative offset', 'r -1 1'],
    ['empty read', 'r 0 0'],
    ['past the source', 'r 11 2'],
    ['oversized read', 'r 0 5'],
    ['empty document', 'n 0'],
    ['invalid page count', 'n 1.5'],
    ['excess pages', 'n 5'],
    ['repeated page count', 'n 1\nn 1'],
    ['data without a count', 'd QQ=='],
    ['empty chunk', 'n 1\nd '],
    ['oversized line', 'n 1\nd ' + 'A'.repeat(65_540)],
    ['output past the cap', 'n 1\nd QUJD\nd RA=='],
    ['read after output', 'n 1\nd QQ==\nr 0 1'],
    ['unknown record', 'n 1\nx 1'],
  ])('stops on %s without another source read', async (_title, transcript) => {
    const { options } = request()
    const { child, finished } = worker([transcript])
    await expect(pythonPdf(options, [0])).rejects.toBeInstanceOf(PdfParserError)
    expect(options.read).not.toHaveBeenCalled()
    expect(child.kill).toHaveBeenCalled()
    expect(finished).toHaveBeenCalledOnce()
  })

  it('charges every repeated byte window against the same budget', async () => {
    const { options } = request()
    worker(['r 0 4', 'r 0 4', 'n 1'])
    await expect(pythonPdf(options, [0])).rejects.toBeInstanceOf(PdfParserError)
    expect(options.read).toHaveBeenCalledExactlyOnceWith(0, 4)
  })

  it('keeps a short source read distinct from an unexportable page', async () => {
    const { options } = request()
    options.read.mockResolvedValueOnce(new Uint8Array(2))
    worker(['r 0 3', 'n 1'])
    const result = pythonPdf(options, [0])
    await expect(result).rejects.toBeInstanceOf(MediaArgumentError)
    await expect(result).rejects.toThrow('changed during reading')
    await expect(result).rejects.not.toBeInstanceOf(PdfParserError)
  })

  it.each([
    ['cancelled source read', new FsError('read aborted', 'FS_ABORTED'), true, true],
    ['independent read failure', new FsError('read aborted', 'FS_ABORTED'), false, false],
    ['permission denial', new FsError('read denied', 'FS_PERMISSION_DENIED'), true, false],
    ['unrelated error with the same code', Object.assign(new Error('read failed'), { code: 'FS_ABORTED' }), true, false],
    ['other failure', new Error('source unavailable'), true, false],
  ] as const)('reports the correct cause for a %s', async (_title, error, cancel, useReason) => {
    const { controller, options } = request()
    const { child, finished } = worker(['r 0 3', 'n 1'])
    const reason = new Error('reader stopped')
    options.read.mockImplementationOnce(async () => {
      if (cancel) controller.abort(reason)
      throw error
    })
    await expect(pythonPdf(options, [0])).rejects.toBe(useReason ? reason : error)
    expect(child.stdin.readableLength).toBe(0)
    expect(finished).toHaveBeenCalledOnce()
  })

  it('preserves the source failure when cancellation races with a missing file service', async () => {
    const { controller, options } = request()
    const { child, finished } = worker(['r 0 3', 'n 1'])
    const error = new Error('source unavailable')
    options.read.mockImplementationOnce(async () => {
      controller.abort()
      throw error
    })
    const unavailable = vi.fn(() => { throw new Error('Optional file service unavailable') })
    vi.doMock('@deepseek-ai/dsh-fs', unavailable)
    try {
      await expect(pythonPdf(options, [0])).rejects.toBe(error)
      expect(unavailable).toHaveBeenCalledOnce()
      expect(child.stdin.readableLength).toBe(0)
      expect(finished).toHaveBeenCalledOnce()
    } finally { vi.doUnmock('@deepseek-ai/dsh-fs') }
  })

  it('stops the worker before sending source bytes when the reader cancels', async () => {
    const { controller, options } = request()
    const { child, finished } = worker(['r 0 3', 'n 1'])
    const reason = new Error('cancelled')
    options.read.mockImplementationOnce(async () => {
      controller.abort(reason)
      return new Uint8Array(3)
    })
    await expect(pythonPdf(options, [0])).rejects.toBe(reason)
    expect(child.stdin.readableLength).toBe(0)
    expect(child.kill).toHaveBeenCalled()
    expect(finished).toHaveBeenCalledOnce()
  })

  it('reports the page limit even if the worker emitted no total', async () => {
    const { options } = request()
    worker([], 25)
    await expect(pythonPdf(options, [])).rejects.toThrow('between 1 and 4 pages')
  })

  it('rejects an unsuccessful worker even after valid output', async () => {
    const { options } = request()
    worker(['n 1', 'd QQ=='], 1)
    await expect(pythonPdf(options, [0])).rejects.toBeInstanceOf(PdfParserError)
  })

  it('never accepts a replacement payload during a whole-document inspection', async () => {
    const { options } = request()
    worker(['n 1', 'd QQ=='])
    await expect(pythonPdf({ ...options, inspect: 'whole' }, [])).rejects.toBeInstanceOf(PdfParserError)
  })
})
