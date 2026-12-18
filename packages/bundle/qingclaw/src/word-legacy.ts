/** Convert an authorized legacy Word snapshot in private local storage. @module */
import { Buffer } from 'node:buffer'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import * as workerThreads from 'node:worker_threads'
import type { FileSystem, FsInfo, FsTarget } from '@deepseek-ai/dsh-fs'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { WordSource } from './word-preview.ts'

// The Node 24 runtime owns this process-wide lock, including cancellation of queued callers.
// The workspace still compiles against Node 22 declarations.
const { locks } = workerThreads as typeof workerThreads & {
  locks: { request<T>(name: string, options: { signal: AbortSignal }, run: () => Promise<T>): Promise<T> }
}

// Kit buffers both input and output and transfers a copy to its worker. Allow headroom
// for Writer, the host, the filesystem provider and concurrent user applications.
/**
 * Bound Word processing by both process and device memory.
 * @returns Byte budget for one in-memory Word copy.
 */
export function wordBufferBudget(): number {
  const memory = Math.min(totalmem(), process.constrainedMemory() || totalmem())
  return Math.floor(memory / 8)
}

/**
 * Read only the authorized ranges. Providers without file size metadata need one bounded snapshot.
 * @param access - the operation's filesystem, selected target, matching metadata and cancellation.
 * @returns a source valid within this operation. Check the version before publishing its results.
 */
export async function wordSourceFor(access: {
  fs: FileSystem
  info: FsInfo
  target: FsTarget
  signal: AbortSignal
}): Promise<WordSource> {
  const { fs, info, target, signal } = access
  if (info.size === undefined) {
    const bytes = await fs.readBytes(target, signal, wordBufferBudget())
    return { size: bytes.length, read: (offset, length) => Promise.resolve(bytes.subarray(offset, offset + length)) }
  }
  return { size: info.size, read: (offset, length) => fs.readByteRange(target, { offset, length }, signal) }
}

async function stage(source: WordSource, path: string, signal: AbortSignal): Promise<void> {
  const file = await open(path, 'wx', 0o600)
  try {
    for (let offset = 0; offset < source.size;) {
      signal.throwIfAborted()
      const length = Math.min(source.size - offset, 1024 * 1024)
      const bytes = await source.read(offset, length)
      if (bytes.length !== length) throw new ToolArgsError(['Word file changed while reading. Reopen it and try again.'])
      signal.throwIfAborted()
      await file.writeFile(bytes, { signal })
      offset += length
    }
  } finally {
    await file.close()
  }
}

async function convert(inputPath: string, outputPath: string, limit: number, signal: AbortSignal): Promise<void> {
  const { createConverter } = await import('@deepseek-ai/libreoffice-kit')
  const kit = createRequire(import.meta.resolve('@deepseek-ai/libreoffice-kit'))
  const converter = await createConverter({
    maxInputBytes: limit, maxOutputBytes: limit,
    // Native helpers require physical paths when running from Electron's ASAR.
    resolveEnginePackage(name) {
      const path = kit.resolve(name + '/package.json')
      return name.endsWith('-wasm') ? path : path.replace(/\.asar(?=[\\/]|$)/u, '.asar.unpacked')
    },
  })
  try {
    await converter.convert({ inputPath, outputPath }, signal)
  } finally {
    await converter.dispose()
  }
}

/**
 * Provide one private DOCX from the packaged local converter. The source remains untouched.
 * @param source - the caller-authorized DOC version.
 * @param signal - cancellation for staging, conversion and range reads.
 * @param run - called once with a temporary source valid only until the returned promise settles.
 * @returns the consumer's result after closing all files and removing both temporary copies.
 */
export async function withLegacyWord<T>(
  source: WordSource, signal: AbortSignal, run: (docx: WordSource) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted()
  const limit = wordBufferBudget()
  if (source.size > limit) throw new ToolArgsError(['Insufficient memory to convert this DOC locally. Save a DOCX copy and retry.'])
  let folder: string | undefined
  try {
    // One Writer at a time across reads and formatting. Release before downstream parsing and OCR.
    const outputPath = await locks.request('qingclaw.word.legacy-conversion', { signal }, async () => {
      signal.throwIfAborted()
      folder = await mkdtemp(join(tmpdir(), 'qingclaw-word-'))
      const inputPath = join(folder, 'input.doc')
      const copy = join(folder, 'copy.docx')
      await stage(source, inputPath, signal)
      signal.throwIfAborted()
      try {
        await convert(inputPath, copy, limit, signal)
        return copy
      } catch (error) {
        signal.throwIfAborted()
        const cause = error instanceof Error && 'code' in error ? error.code : undefined
        const reason = typeof cause === 'string' && /^[a-z-]+$/u.test(cause) ? ' (' + cause + ')' : ''
        throw new ToolArgsError(['Local DOC conversion failed' + reason + '. Check the original or provide an unlocked DOCX copy.'])
      }
    })
    signal.throwIfAborted()
    const file = await open(outputPath, 'r')
    try {
      const { size } = await file.stat()
      const result = await run({
        size,
        async read(offset, length) {
          signal.throwIfAborted()
          if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > size) {
            throw /* plain-error: A local reader must receive an in-bounds byte range. */ new RangeError('Invalid converted Word byte range.')
          }
          const bytes = Buffer.alloc(length)
          for (let at = 0; at < length;) {
            signal.throwIfAborted()
            const { bytesRead } = await file.read(bytes, at, length - at, offset + at)
            if (!bytesRead) throw new ToolArgsError(['Incomplete local Word conversion.'])
            at += bytesRead
          }
          return bytes
        },
      })
      signal.throwIfAborted()
      return result
    } finally {
      await file.close()
    }
  } finally {
    if (folder) await rm(folder, { recursive: true, force: true })
  }
}
