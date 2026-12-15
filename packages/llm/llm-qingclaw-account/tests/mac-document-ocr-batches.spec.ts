/** Preserve validated native pages when another page or worker batch fails. */
import { describe, expect, it, vi } from 'vitest'
import { readLocalDocument } from '../src/local-document.ts'
import { recognizeMacPages } from '../src/mac-document-ocr.ts'

function line(text: string) {
  return { text, confidence: 0.9 }
}

type NativeResponse = string | Error
const nativeResponse = vi.hoisted(() => vi.fn<(revision: string | undefined) => NativeResponse>())
const volume = vi.hoisted(() => vi.fn(async () => ({ bsize: 4096, bavail: 2_000_000 })))
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  statfs: volume,
}))
vi.mock('node:child_process', () => ({
  execFile(_command: string, args: string[], _options: object, callback: (error: Error | null, stdout: string, stderr: string) => void) {
    const reply = nativeResponse(args.at(-1))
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
    [{ text: 'invalid', confidence: 0.5, revision: '2' }],
    [{ text: 'invalid', confidence: -1 }],
    [{ text: 'invalid', confidence: 2 }],
    [{ text: 'invalid' }],
    [{ text: 'invalid', blank: true, confidence: 1 }],
    [{ text: '', blank: false }],
    [{ text: '', confidence: 1 }],
  ])('rejects invalid native output %j', async (page) => {
    nativeResponse.mockReturnValueOnce(JSON.stringify([page]))
    await expect(recognizeMacPages(new Uint8Array(), [0], 'pdf')).rejects.toThrow('incomplete page results')
  })

  it('reports failure if every requested page failed, even if the process returned JSON', async () => {
    nativeResponse.mockReturnValueOnce('[null,null]')
    await expect(recognizeMacPages(new Uint8Array(), [2, 4], 'pdf')).rejects.toThrow('could not recognize')
  })

  it('propagates an output limit failure after a successful batch', async () => {
    const indexes = Array.from({ length: 9 }, (_, index) => index)
    nativeResponse.mockReturnValueOnce(JSON.stringify(Array.from({ length: 8 }, () => line('Read page'))))
      .mockReturnValueOnce(Object.assign(new Error('excess output'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }))
    await expect(recognizeMacPages(new Uint8Array(), indexes, 'pdf')).rejects.toThrow('output limit')
  })
})
