/** Range-based DOCX package access. No handles or filesystem paths escape the caller's file provider. @module */
import { Readable } from 'node:stream'
import { crc32 } from 'node:zlib'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { fromRandomAccessReaderPromise, RandomAccessReader, type Entry, type ZipFile } from 'yauzl'

/** One authorized version of a Word file. Each read must return the entire requested range. */
export interface WordSource {
  readonly size: number
  read(offset: number, length: number): Promise<Uint8Array>
}

const BLOCK = 128 * 1024

function invalid(message: string): never {
  throw new HarnessError(message, 'OFFICE_INVALID_DOCUMENT')
}

class RangeReader extends RandomAccessReader {
  private start = 0
  private block: Uint8Array = new Uint8Array(0)
  indexing = false

  constructor(private readonly source: WordSource, private readonly signal?: AbortSignal) {
    super()
  }

  private async * range(start: number, end: number): AsyncGenerator<Uint8Array> {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > this.source.size) {
      invalid('Invalid DOCX archive range.')
    }
    for (let offset = start; offset < end;) {
      this.signal?.throwIfAborted()
      // Directory records trigger separate reads for every name and header. Coalesce only those reads.
      if (offset < this.start || offset >= this.start + this.block.length) {
        const length = Math.min(BLOCK, (this.indexing ? this.source.size : end) - offset)
        const bytes = await this.source.read(offset, length)
        this.signal?.throwIfAborted()
        if (bytes.length !== length) invalid('The Word file changed or is incomplete. Reopen it and try again.')
        this.start = offset
        this.block = bytes
      }
      const data = this.block.subarray(offset - this.start, end - this.start)
      offset += data.length
      yield data
    }
  }

  override _readStreamForRange(start: number, end: number): Readable {
    return Readable.from(this.range(start, end), { objectMode: false })
  }
}

// Converted DOCs may be repacked at new offsets. Use the original record only when the new local header matches.
async function sameOffset(zip: ZipFile, entry: Entry): Promise<boolean> {
  // A fresh conversion can shrink preceding parts, putting the old header beyond the end of this file.
  if (entry.relativeOffsetOfLocalHeader + 30 > zip.fileSize) return false
  try {
    const header = await zip.readLocalFileHeaderPromise(entry)
    return header.fileName.equals(entry.fileNameRaw) && header.compressionMethod === entry.compressionMethod
      && header.generalPurposeBitFlag === entry.generalPurposeBitFlag
      && (!header.crc32 || header.crc32 === entry.crc32)
      && (!header.compressedSize || header.compressedSize === entry.compressedSize)
  } catch (error) {
    if (error instanceof HarnessError) throw error
    return false
  }
}

/**
 * Read a bounded central directory without inflating entries. The caller closes zip after reading the required parts.
 * @param source - authorized file snapshot.
 * @param signal - cancellation of all access through the returned reader.
 * @param picture - optional previous image record. If unchanged, skip rescanning all entries and return just that record.
 * @returns archive reader and its unique part names.
 */
export async function openWordArchive(
  source: WordSource, signal?: AbortSignal, picture?: Entry,
): Promise<{ zip: ZipFile; entries: Map<string, Entry> }> {
  signal?.throwIfAborted()
  let zip: ZipFile | undefined
  try {
    const reader = new RangeReader(source, signal)
    zip = await fromRandomAccessReaderPromise(reader, source.size, { autoClose: false, strictFileNames: true })
    if (zip.entryCount > 32_768) invalid('Too many DOCX archive entries.')
    if (picture && await sameOffset(zip, picture)) return { zip, entries: new Map([[picture.fileName, picture]]) }
    reader.indexing = true
    const entries = new Map<string, Entry>()
    const names = new Set<string>()
    let metadata = 0
    for await (const entry of zip.eachEntry()) {
      signal?.throwIfAborted()
      const key = entry.fileName.toLowerCase()
      metadata += entry.fileNameLength + entry.extraFieldLength + entry.fileCommentLength
      if (metadata > 8 * 1024 * 1024 || names.has(key) || key.length > 512 || /(^|\/)\.(?:\/|$)|\0/u.test(key)
        || !Number.isSafeInteger(entry.relativeOffsetOfLocalHeader) || entry.relativeOffsetOfLocalHeader + 30 > source.size
        || !Number.isSafeInteger(entry.uncompressedSize) || !Number.isSafeInteger(entry.compressedSize) || entry.isEncrypted()) {
        invalid('Unexpected, encrypted or excessive DOCX archive entries.')
      }
      entries.set(entry.fileName, entry)
      names.add(key)
    }
    reader.indexing = false
    return { zip, entries }
  } catch (cause) {
    zip?.close()
    signal?.throwIfAborted()
    if (cause instanceof HarnessError) throw cause
    throw new HarnessError('Could not open the Word archive. Check the file or save a new DOCX copy.', 'OFFICE_INVALID_DOCUMENT', { cause })
  }
}

/**
 * Inflate one selected entry and verify its length and CRC. Consumers budget declared expansion before iterating.
 * @param zip - open Word archive.
 * @param entry - part selected from this file version.
 * @param signal - cancellation checked between decompression chunks.
 * @returns byte chunks. Discard all data if the final checksum fails.
 */
export async function* wordPart(zip: ZipFile, entry: Entry, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  signal?.throwIfAborted()
  try {
    const stream = await zip.openReadStreamPromise(entry)
    let checksum = 0
    let size = 0
    try {
      for await (const data of stream as AsyncIterable<Uint8Array>) {
        signal?.throwIfAborted()
        size += data.length
        if (size > entry.uncompressedSize) invalid('Unexpected DOCX part length.')
        checksum = crc32(data, checksum)
        yield data
      }
      if (size !== entry.uncompressedSize || checksum !== entry.crc32) invalid('Damaged or changed DOCX part.')
    } finally {
      stream.destroy()
    }
  } catch (cause) {
    signal?.throwIfAborted()
    if (cause instanceof HarnessError) throw cause
    throw new HarnessError('Could not decompress the selected DOCX part.', 'OFFICE_INVALID_DOCUMENT', { cause })
  }
}
