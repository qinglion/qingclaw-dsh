/** Lossless encoding of admitted inline images for the QingClaw gateway. */
import { Buffer } from 'node:buffer'
import { hash } from 'node:crypto'

const PNG = 'data:image/png;base64,'
const WEBP = 'data:image/webp;base64,'
const MIN_BYTES = 64 * 1024
const MAX_BYTES = 2 * 1024 * 1024
const MAX_PIXELS = 2 * 1024 * 1024
const MAX_CACHED_CHARS = 8 * 1024 * 1024
const MAX_ENTRIES = 64

function list(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

// Admit only 8-bit RGB/RGBA rasters with optional square-pixel density metadata.
// Animations, orientation tags, colour profiles and other chunks stay in the PNG.
function plainPng(data: Buffer): boolean {
  if (data.length < MIN_BYTES || data.length > MAX_BYTES || data.readBigUInt64BE() !== 0x89504e470d0a1a0an
    || data.readUInt32BE(8) !== 13 || data.toString('latin1', 12, 16) !== 'IHDR'
    || data[24] !== 8 || (data[25] !== 2 && data[25] !== 6)
    || data.readUInt32BE(16) * data.readUInt32BE(20) > MAX_PIXELS) return false
  let offset = 33
  for (let chunk = 0; chunk < 1024 && offset + 12 <= data.length; chunk++) {
    const type = data.toString('latin1', offset + 4, offset + 8)
    const size = data.readUInt32BE(offset)
    if (offset + 12 + size > data.length) return false
    if (type === 'IEND') return size === 0 && offset + 12 === data.length
    if (type === 'pHYs') {
      if (size !== 9 || data.readUInt32BE(offset + 8) !== data.readUInt32BE(offset + 12)) return false
    } else if (type !== 'IDAT') return false
    offset += 12 + size
  }
  return false
}

async function encode(url: string): Promise<string | null> {
  const source = Buffer.from(url.slice(PNG.length), 'base64')
  if (!plainPng(source)) return null
  const { default: sharp } = await import('sharp')
  const limits = { limitInputPixels: MAX_PIXELS, failOn: 'warning' } as const
  const raster = sharp(source, limits)
  const webp = await raster.clone().webp({ lossless: true, effort: 1 }).toBuffer()
  if (webp.length > source.length * 0.9) return null
  // WebP encoders can discard RGB values under transparent pixels.
  const original = await raster.ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const decoded = await sharp(webp, limits).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  if (original.info.width !== decoded.info.width || original.info.height !== decoded.info.height
    || !original.data.equals(decoded.data)) return null
  return WEBP + webp.toString('base64')
}

interface ImageProjection {
  body: unknown
  pngConverted: number
  pngBytesSaved: number
}

/** One credential generation owns a bounded cache of verified URLs and rejected candidates. */
export class AccountImageTransport {
  private readonly cache = new Map<string, string | null>()
  private readonly pending = new Map<string, Promise<string | null>>()

  private async convert(url: string): Promise<string | null> {
    const id = hash('sha256', url)
    const cached = this.cache.get(id)
    if (cached !== undefined) {
      this.cache.delete(id)
      this.cache.set(id, cached)
      return cached
    }
    const active = this.pending.get(id)
    if (active) return active
    // Keep native raster work bounded across concurrent conversations.
    if (this.pending.size >= 2) return null
    // A missing native codec or rejected input must leave the admitted PNG usable.
    const task = encode(url).catch(() => null)
    this.pending.set(id, task)
    try {
      const result = await task
      let chars = result?.length ?? 0
      for (const entry of this.cache.values()) chars += entry?.length ?? 0
      for (const [key, entry] of this.cache) {
        if (chars <= MAX_CACHED_CHARS && this.cache.size < MAX_ENTRIES) break
        this.cache.delete(key)
        chars -= entry?.length ?? 0
      }
      this.cache.set(id, result)
      return result
    } finally {
      this.pending.delete(id)
    }
  }

  /**
   * Change only the data URL in the outgoing chat payload. Process one raster at a time.
   * @param body - SDK payload after the model's image limits and history projection.
   * @param signal - caller cancellation, checked between native conversions.
   * @returns the projected payload and the bytes saved across its Base64 URLs.
   */
  async project(body: unknown, signal?: AbortSignal): Promise<ImageProjection | undefined> {
    if (!record(body) || !list(body.messages)) return
    const messages: unknown[] = [...body.messages]
    let pngConverted = 0
    let pngBytesSaved = 0
    for (const [index, message] of messages.entries()) {
      if (!record(message) || !list(message.content)) continue
      const content: unknown[] = [...message.content]
      for (const [i, part] of content.entries()) {
        if (!record(part) || part.type !== 'image_url' || !record(part.image_url)) continue
        const url = part.image_url.url
        if (typeof url !== 'string' || !url.startsWith(PNG)
          || url.length < PNG.length + 4 * Math.ceil(MIN_BYTES / 3)
          || url.length > PNG.length + 4 * Math.ceil(MAX_BYTES / 3)) continue
        signal?.throwIfAborted()
        const replacement = await this.convert(url)
        signal?.throwIfAborted()
        if (!replacement) continue
        pngBytesSaved += url.length - replacement.length
        pngConverted++
        content[i] = { ...part, image_url: { ...part.image_url, url: replacement } }
        messages[index] = { ...message, content }
      }
    }
    if (pngConverted) return { body: { ...body, messages }, pngConverted, pngBytesSaved }
  }
}
