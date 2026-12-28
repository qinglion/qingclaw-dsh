/** Preserve validated native pages when another page or worker batch fails. */
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { readLocalDocument } from '../src/local-document.ts'
import { recognizeMacPages } from '../src/mac-document-ocr.ts'

function line(text: string) {
  return { text, confidence: 0.9 }
}

interface InputWorker {
  kill: (signal: string) => boolean
  killed?: boolean
  exitCode?: number
  signalCode?: string
  pendingExit?: { code: number } | { signal: string }
}

type NativeResponse = string | Error | { probe: 'stalled' | 'ready' } | InputWorker
const nativeResponse = vi.hoisted(() => vi.fn<(revision: string | undefined) => NativeResponse>())
const timeouts = vi.hoisted(() => [] as number[])
const volume = vi.hoisted(() => vi.fn(async () => ({ bsize: 4096, bavail: 2_000_000 })))
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  statfs: volume,
}))
vi.mock('node:child_process', () => ({
  execFile(
    _command: string, args: string[], options: { timeout: number },
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) {
    timeouts.push(options.timeout)
    const reply = nativeResponse(args.at(-1))
    if (typeof reply === 'object' && !(reply instanceof Error)) {
      if ('kill' in reply) {
        const child = {
          stdin: new PassThrough(),
          killed: reply.killed ?? false,
          exitCode: reply.exitCode ?? null,
          signalCode: reply.signalCode ?? null,
          kill(signal: string): boolean {
            child.killed = reply.kill(signal)
            return child.killed
          },
        }
        queueMicrotask(() => {
          child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
          if (reply.pendingExit) {
            const error = Object.assign(new Error(), { killed: child.killed, ...reply.pendingExit })
            callback(error, '', 'code' in reply.pendingExit ? 'The image could not be decoded.' : '')
          } else if (child.exitCode === 0) callback(null, JSON.stringify([line('finished')]), '')
          else if (child.killed) callback(Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL' }), '', '')
          else callback(new Error('worker exited'), '', 'The image could not be decoded.')
        })
        return child
      }
      const stderr = new PassThrough()
      queueMicrotask(() => {
        stderr.write('qingclaw-vision-probe-start\n')
        if (reply.probe === 'ready') {
          stderr.write('qingclaw-vision-probe-ready\n')
          setTimeout(() => {
            stderr.end()
            callback(null, JSON.stringify([line('slow page')]), '')
          }, 12_000)
        }
      })
      return { stderr, stdin: null, kill: () => {
        stderr.end()
        queueMicrotask(() => { callback(Object.assign(new Error('timeout'), { killed: true }), '', '') })
        return true
      } }
    }
    if (reply instanceof Error) callback(reply, '', reply.message)
    else callback(null, reply, '')
    return { stdin: null }
  },
}))

describe.runIf(process.platform === 'darwin')('page-level Vision failures', () => {
  it('uses a lighter model on a constrained volume but tolerates an unavailable space estimate', async () => {
    const bytes = new Uint8Array()
    volume.mockResolvedValueOnce({ bsize: 4096, bavail: 250_000 }).mockRejectedValueOnce(new Error('no estimate'))
    nativeResponse
      .mockReturnValueOnce(JSON.stringify([{ text: 'blurred', confidence: 0.5, revision: 2 }]))
      .mockReturnValueOnce(JSON.stringify([{ text: 'clear', confidence: 0.5, revision: 3 }]))
    const lowSpace = await readLocalDocument(bytes, 'photo.png')
    expect(nativeResponse).toHaveBeenLastCalledWith('2')
    expect(lowSpace.pages[0]).toMatchObject({ text: 'blurred', confidence: 0.5, quality_reason: 'low_confidence' })
    const unknownSpace = await readLocalDocument(bytes, 'photo.png')
    expect(nativeResponse).toHaveBeenLastCalledWith('default')
    expect(unknownSpace.pages[0]).toMatchObject({ text: 'clear', confidence: 0.5, finish_reason: 'stop' })
  })

  it.each([
    new Error('Vision failed the Chinese text and number test.'),
    new Error('Vision could not recognize the page.'),
  ])('restarts a failed image worker once on the lighter model for %s', async (failure) => {
    const recovered = { ...line('QINGCLAW OCR 7316'), revision: 2 }
    nativeResponse.mockReturnValueOnce(failure).mockReturnValueOnce(JSON.stringify([recovered]))
    const result = await recognizeMacPages(new Uint8Array(), [0], 'image')
    expect(result).toEqual([recovered])
    expect(nativeResponse.mock.calls.slice(-2)).toEqual([['default'], ['2']])
  })

  it('bounds only a stalled self-test and keeps the remaining deadline for the new process', async () => {
    vi.useFakeTimers()
    try {
      nativeResponse.mockReturnValueOnce({ probe: 'stalled' }).mockReturnValueOnce(JSON.stringify([line('recovered')]))
      const pages = recognizeMacPages(new Uint8Array(), [0], 'image')
      await vi.advanceTimersByTimeAsync(8000)
      expect(await pages).toEqual([line('recovered')])
      expect(timeouts.slice(-2)).toEqual([90_000, 82_000])
      expect(nativeResponse.mock.calls.slice(-2)).toEqual([['default'], ['2']])
      nativeResponse.mockReturnValueOnce(JSON.stringify([line('next scan')]))
      await recognizeMacPages(new Uint8Array(), [0], 'pdf')
      expect(nativeResponse).toHaveBeenLastCalledWith('2')
      await vi.advanceTimersByTimeAsync(120_000)
      nativeResponse.mockReturnValueOnce(JSON.stringify([line('later scan')]))
      await recognizeMacPages(new Uint8Array(), [0], 'image')
      expect(nativeResponse).toHaveBeenLastCalledWith('default')
    } finally { vi.useRealTimers() }
  })

  it('restarts a blocked lighter self-test only once within the original time limit', async () => {
    vi.useFakeTimers()
    try {
      const initial = nativeResponse.mock.calls.length
      nativeResponse.mockReturnValueOnce(new Error('Vision failed the Chinese text and number test.'))
        .mockReturnValueOnce({ probe: 'stalled' }).mockReturnValueOnce(JSON.stringify([line('recovered')]))
      const pages = recognizeMacPages(new Uint8Array(), [0], 'image')
      await vi.advanceTimersByTimeAsync(20_000)
      expect(await pages).toEqual([line('recovered')])
      expect(timeouts.slice(-3)).toEqual([90_000, 90_000, 70_000])
      expect(nativeResponse.mock.calls.slice(initial)).toEqual([['default'], ['2'], ['2']])
    } finally { vi.useRealTimers() }
  })

  it('keeps the original deadline and surfaces a failed replacement on a constrained volume', async () => {
    vi.useFakeTimers()
    try {
      const initial = nativeResponse.mock.calls.length
      volume.mockResolvedValueOnce({ bsize: 4096, bavail: 250_000 })
      nativeResponse.mockReturnValueOnce({ probe: 'stalled' })
        .mockReturnValueOnce(new Error('Vision failed the Chinese text and number test.'))
      const pages = expect(recognizeMacPages(new Uint8Array(), [0], 'pdf')).rejects.toThrow('Chinese text')
      await vi.advanceTimersByTimeAsync(20_000)
      await pages
      expect(timeouts.slice(-2)).toEqual([90_000, 70_000])
      expect(nativeResponse.mock.calls.slice(initial)).toEqual([['2'], ['2']])
    } finally { vi.useRealTimers() }
  })

  it('allows a slow page to finish once the default model has passed its self-test', async () => {
    vi.useFakeTimers()
    try {
      const initial = nativeResponse.mock.calls.length
      nativeResponse.mockReturnValueOnce({ probe: 'ready' })
      const pages = recognizeMacPages(new Uint8Array(), [0], 'pdf')
      await vi.advanceTimersByTimeAsync(12_000)
      expect(await pages).toEqual([line('slow page')])
      expect(nativeResponse.mock.calls.slice(initial)).toEqual([['default']])
    } finally { vi.useRealTimers() }
  })

  it('recovers a failed PDF self-test without filling in unreadable pages', async () => {
    const recovered = { ...line('First'), revision: 2 }
    nativeResponse.mockReturnValueOnce(new Error('Vision failed the Chinese text and number test.'))
      .mockReturnValueOnce(JSON.stringify([recovered, null]))
    expect(await recognizeMacPages(new Uint8Array(), [0, 1], 'pdf')).toEqual([recovered, null])
    expect(nativeResponse.mock.calls.slice(-2)).toEqual([['default'], ['2']])
  })

  it('stops after the second failed self-test and never retries invalid images', async () => {
    const failure = new Error('Vision failed the Chinese text and number test.')
    const initial = nativeResponse.mock.calls.length
    nativeResponse.mockReturnValueOnce(failure).mockReturnValueOnce(failure)
      .mockReturnValueOnce(new Error('The image could not be decoded.'))
    await expect(recognizeMacPages(new Uint8Array(), [0], 'image')).rejects.toThrow('Chinese text')
    await expect(recognizeMacPages(new Uint8Array(), [0], 'image')).rejects.toThrow('could not be decoded')
    expect(nativeResponse.mock.calls.slice(initial)).toEqual([['default'], ['2'], ['default']])
  })

  it('does not restart recognition if the request was cancelled during the self-test', async () => {
    const controller = new AbortController()
    const initial = nativeResponse.mock.calls.length
    nativeResponse.mockImplementationOnce(() => {
      controller.abort(new Error('cancelled'))
      return new Error('Vision failed the Chinese text and number test.')
    })
    await expect(recognizeMacPages(new Uint8Array(), [0], 'image', controller.signal)).rejects.toThrow('cancelled')
    expect(nativeResponse.mock.calls.slice(initial)).toEqual([['default']])
  })

  it('preserves a caller-supplied cancellation reason during a failed probe', async () => {
    const initial = nativeResponse.mock.calls.length
    const controller = new AbortController()
    const reason = { closed: true }
    nativeResponse.mockImplementationOnce(() => {
      controller.abort(reason)
      return new Error('Vision failed the Chinese text and number test.')
    })
    await expect(recognizeMacPages(new Uint8Array(), [0], 'image', controller.signal)).rejects.toBe(reason)
    expect(nativeResponse.mock.calls.length).toBe(initial + 1)
  })

  it('preserves the write failure when it stops a live image worker', async () => {
    const initial = nativeResponse.mock.calls.length
    const kill = vi.fn((_signal: string) => true)
    nativeResponse.mockReturnValueOnce({ kill })
    const result = recognizeMacPages(Uint8Array.of(1), [0], 'image')
    await expect(result).rejects.toMatchObject({ code: 'OCR_FAILED', cause: { code: 'EPIPE' } })
    expect(kill).toHaveBeenCalledWith('SIGKILL')
    expect(nativeResponse.mock.calls.length).toBe(initial + 1)
  })

  it.each([
    [{ code: 1 }, 'could not be decoded'],
    [{ signal: 'SIGTERM' }, 'SIGTERM'],
  ] as const)('reports the actual exit when the input error raced %j', async (pendingExit, detail) => {
    const kill = vi.fn(() => true)
    nativeResponse.mockReturnValueOnce({ kill, pendingExit })
    const result = recognizeMacPages(Uint8Array.of(1), [0], 'image')
    await expect(result).rejects.toMatchObject({ code: 'OCR_FAILED' })
    await expect(result).rejects.toThrow(detail)
    expect(kill).toHaveBeenCalledTimes(1)
  })

  it('keeps the timeout when the deadline closed the input pipe', async () => {
    const kill = vi.fn(() => true)
    nativeResponse.mockReturnValueOnce({ kill, killed: true })
    await expect(recognizeMacPages(Uint8Array.of(1), [0], 'image')).rejects.toMatchObject({ code: 'OCR_TIMEOUT' })
    expect(kill).not.toHaveBeenCalled()
  })

  it('keeps caller cancellation while stopping a worker after an input failure', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const kill = () => {
      controller.abort(reason)
      return true
    }
    nativeResponse.mockReturnValueOnce({ kill })
    await expect(recognizeMacPages(Uint8Array.of(1), [0], 'image', controller.signal)).rejects.toBe(reason)
  })

  it('accepts a completed read despite a late input error', async () => {
    const kill = vi.fn(() => false)
    nativeResponse.mockReturnValueOnce({ kill, exitCode: 0 })
    await expect(recognizeMacPages(Uint8Array.of(1), [0], 'image')).resolves.toEqual([line('finished')])
    expect(kill).not.toHaveBeenCalled()
  })

  it.each([{ exitCode: 1 }, { signalCode: 'SIGTERM' }])('does not kill a worker that already exited with %j', async (exit) => {
    const kill = vi.fn(() => false)
    nativeResponse.mockReturnValueOnce({ ...exit, kill })
    await expect(recognizeMacPages(Uint8Array.of(1), [0], 'image')).rejects.toThrow('could not be decoded')
    expect(kill).not.toHaveBeenCalled()
  })

  it('keeps the decode failure when the worker already exited with its input closed', async () => {
    const kill = vi.fn((_signal: string) => false)
    nativeResponse.mockReturnValueOnce({ kill })
    const result = recognizeMacPages(Uint8Array.of(1), [0], 'image')
    await expect(result).rejects.toMatchObject({
      code: 'OCR_FAILED', message: 'macOS local OCR failed: The image could not be decoded.',
    })
    expect(kill).toHaveBeenCalledTimes(1)
    expect(kill).toHaveBeenCalledWith('SIGKILL')
  })

  it.each([
    ['SIGTERM', 1, 'SIGTERM'],
    [null, 'ENOENT', 'ENOENT'],
    [null, undefined, 'system service unavailable'],
  ] as const)('reports an empty-stderr failure with signal %s and code %s', async (signal, code, detail) => {
    const failure = Object.assign(new Error(), { signal, code })
    nativeResponse.mockReturnValueOnce(failure)
    const result = recognizeMacPages(new Uint8Array(), [0], 'image')
    await expect(result).rejects.toMatchObject({ code: 'OCR_FAILED', message: `macOS local OCR failed: ${detail}` })
  })

  it('retains the cause of a synchronous launch failure without showing the command', async () => {
    const cause = new Error('command details')
    nativeResponse.mockImplementationOnce(() => { throw cause })
    const result = recognizeMacPages(new Uint8Array(), [0], 'image')
    await expect(result).rejects.toMatchObject({ code: 'OCR_FAILED', message: 'macOS local OCR failed.' })
    await expect(result).rejects.toHaveProperty('cause', cause)
  })

  it('carries a successful legacy retry between batches but not across requests', async () => {
    const indexes = Array.from({ length: 9 }, (_, index) => index)
    const legacy = { ...line('recovered'), revision: 2 }
    nativeResponse
      .mockReturnValueOnce(JSON.stringify(Array.from({ length: 8 }, () => legacy)))
      .mockReturnValueOnce(JSON.stringify([legacy]))
      .mockReturnValueOnce(JSON.stringify([line('new document')]))
    const pages = await recognizeMacPages(new Uint8Array(), indexes, 'pdf')
    expect(pages).toHaveLength(9)
    await recognizeMacPages(new Uint8Array(), [0], 'pdf')
    expect(nativeResponse.mock.calls.slice(-3)).toEqual([['default'], ['2'], ['default']])
  })

  it('preserves successful pages on both sides of a failed batch', async () => {
    const indexes = Array.from({ length: 17 }, (_, index) => index)
    const first = [line('First'), null, line('Third'), { text: '', blank: true }, line('Fifth'), line('Sixth'), line('Seventh'), line('Eighth')]
    nativeResponse
      .mockReturnValueOnce(JSON.stringify(first))
      .mockReturnValueOnce(new Error('system service unavailable'))
      .mockReturnValueOnce(JSON.stringify([line('Last')]))
    const pages = await recognizeMacPages(new Uint8Array(), indexes, 'pdf')
    expect(pages).toEqual([...first, ...Array<null>(8).fill(null), line('Last')])
  })

  it.each([
    [{ text: 42, confidence: 1 }],
    [{ text: 'invalid', confidence: 0.5, revision: '2' }],
    [{ text: 'invalid', confidence: -1 }],
    [{ text: 'invalid', confidence: 2 }],
    [{ text: 'invalid' }],
    [{ text: 'invalid', blank: true, confidence: 1 }],
    [{ text: '', blank: false }],
    [{ text: '', confidence: 1 }],
  ])('rejects invalid native output %j', async (page) => {
    nativeResponse.mockReturnValueOnce(JSON.stringify([page]))
    const result = recognizeMacPages(new Uint8Array(), [0], 'pdf')
    await expect(result).rejects.toThrow('incomplete page results')
    await expect(result).rejects.toMatchObject({ code: 'OCR_INVALID_RESPONSE' })
  })

  it('preserves the decoding failure when the native response is malformed', async () => {
    nativeResponse.mockReturnValueOnce('{')
    const result = recognizeMacPages(new Uint8Array(), [0], 'pdf')
    await expect(result).rejects.toMatchObject({ code: 'OCR_INVALID_RESPONSE' })
    await expect(result).rejects.toHaveProperty('cause', expect.any(SyntaxError))
  })

  it('reports failure if every requested page failed, even if the process returned JSON', async () => {
    nativeResponse.mockReturnValueOnce('[null,null]')
    await expect(recognizeMacPages(new Uint8Array(), [2, 4], 'pdf')).rejects.toThrow('could not recognize')
  })

  it('stops before starting another batch when the first reply uses the exact output budget', async () => {
    const initial = nativeResponse.mock.calls.length
    const reply = JSON.stringify(Array.from({ length: 8 }, () => line('text')))
    nativeResponse.mockReturnValueOnce(reply.padEnd(16 * 1024 * 1024))
    const indexes = Array.from({ length: 9 }, (_, i) => i)
    await expect(recognizeMacPages(new Uint8Array(), indexes, 'pdf')).rejects.toMatchObject({ code: 'OCR_OUTPUT_LIMIT' })
    expect(nativeResponse.mock.calls).toHaveLength(initial + 1)
  })

  it('propagates an output limit failure after a successful batch', async () => {
    const indexes = Array.from({ length: 9 }, (_, index) => index)
    nativeResponse.mockReturnValueOnce(JSON.stringify(Array.from({ length: 8 }, () => line('Read page'))))
      .mockReturnValueOnce(Object.assign(new Error('excess output'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }))
    await expect(recognizeMacPages(new Uint8Array(), indexes, 'pdf')).rejects.toThrow('output limit')
  })

  const rejectedProbe = 'qingclaw-vision-probe-start\nqingclaw-vision-probe-rejected\nVision could not recognize the page.'

  it('restarts a rejected Vision calibration on a constrained volume within the image deadline', async () => {
    vi.useFakeTimers()
    try {
      const initial = nativeResponse.mock.calls.length
      volume.mockResolvedValueOnce({ bsize: 4096, bavail: 250_000 })
      nativeResponse.mockImplementationOnce(() => {
        vi.advanceTimersByTime(3996)
        return new Error(rejectedProbe)
      }).mockReturnValueOnce(JSON.stringify([line('recovered')]))
      expect(await recognizeMacPages(new Uint8Array(), [0], 'image')).toEqual([line('recovered')])
      expect(nativeResponse.mock.calls.slice(initial)).toEqual([['2'], ['2']])
      expect(timeouts.slice(-2)).toEqual([90_000, 86_004])
    } finally { vi.useRealTimers() }
  })

  it('stops after the replacement Vision calibration is also rejected', async () => {
    const initial = nativeResponse.mock.calls.length
    volume.mockResolvedValueOnce({ bsize: 4096, bavail: 250_000 })
    nativeResponse.mockReturnValue(new Error(rejectedProbe))
    try {
      await expect(recognizeMacPages(new Uint8Array(), [0], 'image')).rejects.toThrow('could not recognize')
      expect(nativeResponse.mock.calls.slice(initial)).toEqual([['2'], ['2']])
    } finally { nativeResponse.mockReset() }
  })

  it('restarts a calibrated image worker once after Vision rejects a page on a constrained volume', async () => {
    const initial = nativeResponse.mock.calls.length
    const ready = new Error('qingclaw-vision-probe-ready\nVision could not recognize the page.')
    const page = { ...line('QINGCLAW OCR 7316'), revision: 2 }
    volume.mockResolvedValueOnce({ bsize: 4096, bavail: 250_000 })
    nativeResponse.mockReturnValueOnce(ready).mockReturnValueOnce(JSON.stringify([page]))
    expect(await recognizeMacPages(new Uint8Array(), [0], 'image')).toEqual([page])
    expect(nativeResponse.mock.calls.slice(initial)).toEqual([['2'], ['2']])
    expect(timeouts.at(-1)).toBeLessThanOrEqual(90_000)
  })

  it('does not loop when another calibrated worker rejects the same scan', async () => {
    const initial = nativeResponse.mock.calls.length
    const ready = new Error('qingclaw-vision-probe-ready\nVision could not recognize the page.')
    volume.mockResolvedValueOnce({ bsize: 4096, bavail: 250_000 })
    nativeResponse.mockReturnValue(ready)
    try {
      await expect(recognizeMacPages(new Uint8Array(), [0], 'image')).rejects.toThrow('could not recognize')
      expect(nativeResponse.mock.calls.slice(initial)).toEqual([['2'], ['2']])
    } finally { nativeResponse.mockReset() }
  })

  it.each([
    ['pdf', 'qingclaw-vision-probe-ready\nVision could not recognize the page.'],
    ['image', 'qingclaw-vision-probe-start\nVision could not recognize the page.'],
    ['image', 'qingclaw-vision-probe-start\nVision failed the Chinese text and number test.'],
    ['image', 'qingclaw-vision-probe-rejected\nVision could not recognize the page.'],
    ['pdf', rejectedProbe],
    ['image', 'qingclaw-vision-probe-ready\nThe image could not be decoded.'],
  ] as const)('leaves other failures on the lighter model alone for %s and %s', async (kind, message) => {
    const initial = nativeResponse.mock.calls.length
    volume.mockResolvedValueOnce({ bsize: 4096, bavail: 250_000 })
    nativeResponse.mockReturnValueOnce(new Error(message))
    await expect(recognizeMacPages(new Uint8Array(), [0], kind)).rejects.toThrow(message)
    expect(nativeResponse.mock.calls.slice(initial)).toEqual([['2']])
  })

  it('uses the remaining image budget when the first two workers fail', async () => {
    vi.useFakeTimers()
    try {
      const initial = nativeResponse.mock.calls.length
      nativeResponse.mockImplementationOnce(() => {
        vi.advanceTimersByTime(4_000)
        return new Error('Vision failed the Chinese text and number test.')
      }).mockImplementationOnce(() => {
        vi.advanceTimersByTime(3_000)
        return new Error('qingclaw-vision-probe-ready\nVision could not recognize the page.')
      }).mockReturnValueOnce(JSON.stringify([line('recovered')]))
      expect(await recognizeMacPages(new Uint8Array(), [0], 'image')).toEqual([line('recovered')])
      expect(nativeResponse.mock.calls.slice(initial)).toEqual([['default'], ['2'], ['2']])
      expect(timeouts.slice(-3)).toEqual([90_000, 86_000, 83_000])
    } finally { vi.useRealTimers() }
  })

  it('does not repeat a calibrated image request terminated by its deadline', async () => {
    const initial = nativeResponse.mock.calls.length
    volume.mockResolvedValueOnce({ bsize: 4096, bavail: 250_000 })
    const failure = new Error('qingclaw-vision-probe-ready\nVision could not recognize the page.')
    nativeResponse.mockReturnValueOnce(Object.assign(failure, { killed: true }))
    await expect(recognizeMacPages(new Uint8Array(), [0], 'image')).rejects.toThrow('timed out')
    expect(nativeResponse.mock.calls.slice(initial)).toEqual([['2']])
  })
})
