/** Preserve validated native pages when another page or worker batch fails. */
import { describe, expect, it, vi } from 'vitest'
import { recognizeMacPages } from '../src/mac-document-ocr.ts'

type NativeResponse = string | Error
const nativeResponse = vi.hoisted(() => vi.fn<() => NativeResponse>())
vi.mock('node:child_process', () => ({
  execFile(_command: string, _args: string[], _options: object, callback: (error: Error | null, stdout: string, stderr: string) => void) {
    const reply = nativeResponse()
    if (reply instanceof Error) callback(reply, '', reply.message)
    else callback(null, reply, '')
    return { stdin: null }
  },
}))

describe.runIf(process.platform === 'darwin')('page-level Vision failures', () => {
  it('preserves successful pages on both sides of a failed batch', async () => {
    const indexes = Array.from({ length: 17 }, (_, index) => index)
    nativeResponse
      .mockReturnValueOnce(JSON.stringify(['First', null, 'Third', '', 'Fifth', 'Sixth', 'Seventh', 'Eighth']))
      .mockReturnValueOnce(new Error('system service unavailable'))
      .mockReturnValueOnce('["Last"]')
    const pages = await recognizeMacPages(new Uint8Array(), indexes, 'pdf')
    expect(pages).toEqual(['First', '', 'Third', '', 'Fifth', 'Sixth', 'Seventh', 'Eighth', ...Array<string>(8).fill(''), 'Last'])
  })

  it('reports failure if every requested page failed, even if the process returned JSON', async () => {
    nativeResponse.mockReturnValueOnce('[null,null]')
    await expect(recognizeMacPages(new Uint8Array(), [2, 4], 'pdf')).rejects.toThrow('could not recognize')
  })

  it('propagates an output limit failure after a successful batch', async () => {
    const indexes = Array.from({ length: 9 }, (_, index) => index)
    nativeResponse.mockReturnValueOnce(JSON.stringify(Array<string>(8).fill('Read page')))
      .mockReturnValueOnce(Object.assign(new Error('excess output'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }))
    await expect(recognizeMacPages(new Uint8Array(), indexes, 'pdf')).rejects.toThrow('output limit')
  })
})
