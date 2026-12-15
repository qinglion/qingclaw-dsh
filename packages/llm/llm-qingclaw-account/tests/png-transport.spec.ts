/** Verify transport-only image savings, exact decoded pixels and fallback. */
import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccountImageTransport } from '../src/png-transport.ts'

const label = { type: 'text', text: 'page 1' }
const pngUrl = (image: Buffer) => 'data:image/png;base64,' + image.toString('base64')
const imagePart = (url: string) => ({ type: 'image_url', image_url: { url, detail: 'high' } })
const input = (...urls: string[]) => ({ messages: [{ role: 'user', content: [label, ...urls.map(imagePart)] }] })

function image() {
  return sharp({ create: { width: 256, height: 128, channels: 4, background: '#8899aaee' } })
}

afterEach(() => {
  vi.doUnmock('sharp')
})

describe('account image transport', () => {
  it('preserves exact RGBA and all other content while sharing concurrent and repeated conversions', async () => {
    const original = await image().png({ compressionLevel: 0 }).toBuffer()
    const source = pngUrl(original)
    const body = input(source, 'https://invalid.test/file.png')
    const cache = new AccountImageTransport()
    const [result, overlap] = await Promise.all([cache.project(body), cache.project(body)])
    expect(overlap).toEqual(result)
    expect(await cache.project(body)).toEqual(result)
    expect(body.messages[0]!.content[1]).toEqual(imagePart(source))
    const payload = result?.body as ReturnType<typeof input>
    const content = payload.messages[0]!.content
    const replacement = content[1] as ReturnType<typeof imagePart>
    const url = replacement.image_url.url
    expect(url).toMatch(/^data:image\/webp;base64,/)
    expect(url.length).toBeLessThan(source.length * 0.9)
    expect(replacement.image_url.detail).toBe('high')
    expect(content[0]).toBe(label)
    expect(content[2]).toBe(body.messages[0]!.content[2])
    expect(result).toMatchObject({ pngConverted: 1, pngBytesSaved: source.length - url.length })
    const decoded = await sharp(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')).raw().toBuffer()
    expect(decoded.equals(await sharp(original).raw().toBuffer())).toBe(true)
  })

  it('keeps the original when pixels under full transparency would change', async () => {
    const hidden = await sharp({ create: { width: 256, height: 128, channels: 4, background: '#ff330000' } })
      .png({ compressionLevel: 0 }).toBuffer()
    const cache = new AccountImageTransport()
    expect(await cache.project(input(pngUrl(hidden)))).toBeUndefined()
  })

  it('ignores small images, metadata, corrupt or oversized PNGs and poor compression', async () => {
    const cache = new AccountImageTransport()
    const tiny = await image().png().toBuffer()
    const tagged = await image().withMetadata().png({ compressionLevel: 0 }).toBuffer()
    const noise = await sharp(randomBytes(256 * 128 * 3), { raw: { width: 256, height: 128, channels: 3 } }).png().toBuffer()
    const oversized = Buffer.alloc(2 * 1024 * 1024 + 1)
    const invalid = tagged.subarray(0, tagged.length - 12)
    const huge = await image().png({ compressionLevel: 0 }).toBuffer()
    huge.writeUInt32BE(0xffff, 16)
    for (const png of [tiny, tagged, noise, oversized, invalid, huge]) {
      expect(await cache.project(input(pngUrl(png)))).toBeUndefined()
    }
    expect(await cache.project({ messages: [{ role: 'user', content: 'text' }] })).toBeUndefined()
  })

  it('falls back to the original PNG when the optional encoder cannot load', async () => {
    const png = await image().png({ compressionLevel: 0 }).toBuffer()
    const body = input(pngUrl(png))
    const unavailable = vi.fn(() => { throw new Error('binary unavailable') })
    vi.doMock('sharp', unavailable)
    const cache = new AccountImageTransport()
    expect(await cache.project(body)).toBeUndefined()
    expect(await cache.project(body)).toBeUndefined()
    expect(unavailable).toHaveBeenCalledOnce()
  })

  it('honors caller cancellation before handling another image', async () => {
    const png = await image().png({ compressionLevel: 0 }).toBuffer()
    const cache = new AccountImageTransport()
    const signal = AbortSignal.abort(new Error('cancelled'))
    await expect(cache.project(input(pngUrl(png)), signal)).rejects.toThrow('cancelled')
  })
})
