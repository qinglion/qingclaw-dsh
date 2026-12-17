/** Keep formatting XML in memory and stream unchanged media into the one atomic output buffer. @module */
import { Buffer } from 'node:buffer'
import { crc32, deflateRawSync } from 'node:zlib'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { Zip, type ZipInputFile } from 'fflate'
import { wordBufferBudget } from './word-legacy.ts'
import { type openWordArchive, wordPart } from './word-preview-archive.ts'

type Archive = Awaited<ReturnType<typeof openWordArchive>>
const DOC = 'word/document.xml'

/**
 * Leave space for UTF-16, the parser tree and the new text.
 * @returns Maximum bytes of structural XML to retain.
 */
export function xmlBudget(): number {
  return Math.min(64 * 1024 * 1024, Math.floor(wordBufferBudget() / 16))
}

/**
 * Verify the package and fetch the XML required to check protection and edit the body.
 * @param archive - an authorized, open DOCX.
 * @param signal - cancellation checked at each read.
 * @returns the parts required for direct formatting.
 */
export async function formatParts(archive: Archive, signal: AbortSignal): Promise<Map<string, Uint8Array>> {
  const parts = new Map<string, Uint8Array>()
  let expanded = 0
  let xml = 0
  const budget = wordBufferBudget()
  for (const [name, entry] of archive.entries) {
    signal.throwIfAborted()
    if (/(^|\/)(?:_xmlsignatures\/|vbaproject\.bin$)/iu.test(name)) {
      throw new ToolArgsError(['Signed documents and macros cannot be formatted.'])
    }
    expanded += Math.max(entry.compressedSize, entry.uncompressedSize)
    if (expanded > budget || entry.uncompressedSize >= 2 ** 32 || (entry.compressionMethod !== 0 && entry.compressionMethod !== 8)) {
      throw new ToolArgsError(['DOCX contents exceed safe limits or use unsupported compression.'])
    }
    if (name !== '[Content_Types].xml' && !name.endsWith('.rels') && !/^word\/.*\.xml$/u.test(name)) continue
    xml += entry.uncompressedSize
    if (xml > xmlBudget()) throw new ToolArgsError(['Too much XML for safe direct Word formatting.'])
    const bytes = Buffer.alloc(entry.uncompressedSize)
    let offset = 0
    for await (const data of wordPart(archive.zip, entry, signal)) {
      bytes.set(data, offset)
      offset += data.length
    }
    parts.set(name, bytes)
  }
  return parts
}

/**
 * Preserve compressed media without inflating or re-encoding whole pictures in memory.
 * @param archive - the verified DOCX.
 * @param document - replacement document.xml.
 * @param checked - parts already verified while reading XML.
 * @param signal - operation cancellation.
 * @returns the complete copy required by the filesystem's atomic create operation.
 */
export async function formatCopy(
  archive: Archive, document: Uint8Array, checked: ReadonlyMap<string, Uint8Array>, signal: AbortSignal,
): Promise<Uint8Array> {
  const replacement = deflateRawSync(document, { level: 1 })
  // Without comments or extras, ZIP32 uses 30 + 16 + 46 bytes per record and a 22-byte trailer.
  let length = 22
  for (const [name, entry] of archive.entries) {
    length += 92 + Buffer.byteLength(name) * 2 + (name === DOC ? replacement.length : entry.compressedSize)
  }
  if (length > wordBufferBudget() || length >= 2 ** 32) throw new ToolArgsError(['Not enough memory for the formatted DOCX copy.'])
  const output = Buffer.alloc(length)
  let offset = 0
  const zip = new Zip((error, chunk) => {
    if (error) throw error
    output.set(chunk, offset)
    offset += chunk.length
  })
  for (const [filename, entry] of archive.entries) {
    signal.throwIfAborted()
    const part: ZipInputFile = filename === DOC
      ? { filename, crc: crc32(document), size: document.length, compression: 8 }
      : { filename, crc: entry.crc32, size: entry.uncompressedSize, compression: entry.compressionMethod }
    zip.add(part)
    const emit = part.ondata
    if (!emit) throw new ToolArgsError(['Could not create a DOCX part.'])
    if (filename === DOC) {
      emit(null, replacement, true)
      continue
    }
    // Copy stored bytes during verification. For deflated parts retain the original
    // compression and CRC; validate the inflated data in bounded chunks first.
    if (!checked.has(filename)) {
      for await (const data of wordPart(archive.zip, entry, signal)) {
        if (!part.compression) emit(null, new Uint8Array(data), false)
      }
    }
    if (part.compression) {
      const stream = await archive.zip.openReadStreamPromise(entry, { decodeFileData: false })
      try {
        for await (const bytes of stream) {
          signal.throwIfAborted()
          if (!(bytes instanceof Uint8Array)) throw new ToolArgsError(['Invalid DOCX bytes.'])
          emit(null, new Uint8Array(bytes), false)
        }
      } finally {
        stream.destroy()
      }
    } else {
      const xml = checked.get(filename)
      if (xml) emit(null, new Uint8Array(xml), false)
    }
    emit(null, new Uint8Array(0), true)
  }
  zip.end()
  if (length !== offset) throw new ToolArgsError(['Incomplete DOCX copy.'])
  return output
}
