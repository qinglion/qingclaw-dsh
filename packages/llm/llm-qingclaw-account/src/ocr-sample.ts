/** Prepare one user-selected text line locally without writing or sending source content. @module */
import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Selection from the user's confirmed preview of an oriented page. */
export interface OcrSampleRequest {
  readonly userApproved: true
  /** One-based page chosen by the user. The caller supplies only this rendered page. */
  readonly page: number
  /** Pixel bounds relative to the top left after applying EXIF orientation. */
  readonly crop: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
  /** One corrected line entered or verified by the user. */
  readonly text: string
}

function invalidCrop(): HarnessError {
  return new HarnessError('Select a single line within the page, at most 4096 × 512 pixels and one quarter of its area.', 'OCR_SAMPLE_INVALID_CROP')
}

/**
 * Encode one explicitly approved crop. Only a trusted user action may supply approval.
 * Keep this operation out of model tools and automatic document reading.
 * @param bytes - authorized PNG or JPEG for the selected page, up to 20 MiB.
 * @param request - the user's page, selection and corrected text, confirmed together.
 * @param signal - when provided, cancellation discards the sample before it is returned.
 * @returns metadata-free PNG pixels and a JSON label containing just the corrected text.
 */
export async function createOcrSample(
  bytes: Uint8Array, request: OcrSampleRequest, signal?: AbortSignal,
): Promise<{ png: Uint8Array; json: string }> {
  signal?.throwIfAborted()
  const approval: unknown = request.userApproved
  if (approval !== true) {
    throw new HarnessError('Confirm the selected line and corrected text before saving a sample.', 'OCR_SAMPLE_APPROVAL_REQUIRED')
  }
  const { page, text, crop } = request
  if (!Number.isSafeInteger(page) || page < 1) throw new HarnessError('Select a valid page.', 'OCR_SAMPLE_INVALID_PAGE')
  if (typeof text !== 'string' || text.length > 512 || !text.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)) {
    throw new HarnessError('Enter a single corrected line of up to 512 characters.', 'OCR_SAMPLE_INVALID_TEXT')
  }
  const { left, top, width, height } = crop
  if (![left, top, width, height].every(Number.isSafeInteger)
    || left < 0 || top < 0 || width < 1 || height < 1 || width > 4096 || height > 512) throw invalidCrop()

  // Snapshot the approved bytes and coordinates before yielding to the native decoder.
  if (!bytes.byteLength || bytes.byteLength > 20 * 1024 * 1024) {
    throw new HarnessError('Choose a page image up to 20 MiB.', 'OCR_SAMPLE_INVALID_IMAGE')
  }
  const image = Buffer.from(bytes)
  if (image.length < 8 || (image.readBigUInt64BE() !== 0x89504e470d0a1a0an && image.readUIntBE(0, 3) !== 0xffd8ff)) {
    throw new HarnessError('Use a PNG or JPEG image of the selected page.', 'OCR_SAMPLE_INVALID_IMAGE')
  }
  try {
    const { default: sharp } = await import('sharp')
    signal?.throwIfAborted()
    const raster = sharp(image, { limitInputPixels: 64_000_000, failOn: 'warning' })
    const meta = await raster.metadata()
    signal?.throwIfAborted()
    if ((meta.pages ?? 1) !== 1 || (meta.format !== 'png' && meta.format !== 'jpeg')) {
      throw new HarnessError('Use one still PNG or JPEG image.', 'OCR_SAMPLE_INVALID_IMAGE')
    }
    const size = meta.autoOrient
    if (left + width > size.width || top + height > size.height || width * height * 4 > size.width * size.height) {
      throw invalidCrop()
    }
    // Flatten hidden colour channels and re-encode with no source metadata or page identity.
    const png = await raster.autoOrient().extract({ left, top, width, height })
      .flatten({ background: '#ffffff' }).toColourspace('srgb').png().toBuffer()
    signal?.throwIfAborted()
    return { png, json: JSON.stringify({ text }) + '\n' }
  } catch (cause) {
    signal?.throwIfAborted()
    if (cause instanceof HarnessError) throw cause
    throw new HarnessError('Could not decode the selected page image.', 'OCR_SAMPLE_INVALID_IMAGE', { cause })
  }
}
