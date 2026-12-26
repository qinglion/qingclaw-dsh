/** Per-profile, authenticated checkpoints for original PDF pages and pending upload IDs. @module */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import { FileLockError, withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { OcrPage } from './ocr-output.ts'
import type { PendingBatch } from './pdf-batches.ts'

/** Scoped to a persistent Host profile, account grant and conversation. */
export interface ResumeScope {
  readonly dir: string
  readonly secret: Buffer
  readonly isCurrent?: () => Promise<boolean>
}

const RETENTION = 30 * 86_400_000

async function regular(path: string): Promise<boolean> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.nlink !== 1) throw new HarnessError('Invalid PDF progress file.', 'OCR_INVALID_FILE')
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

async function offlineSecret(dir: string): Promise<Buffer> {
  const file = join(dir, 'offline.key')
  if (!await regular(file)) {
    try {
      await writeFile(file, randomBytes(32), { mode: 0o600, flag: 'wx' })
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    }
  }
  if (await regular(file) && (await lstat(file)).size === 32) return readFile(file)
  throw new HarnessError('Cannot open offline PDF progress.', 'OCR_INVALID_KEY')
}

/**
 * Use the local credential snapshot only. No account or OCR network request is needed.
 * @param ctx - active plugin profile.
 * @param session - durable session ID. Unscoped reads do not create files.
 * @param captured - Login at read start, null when signed out. Omit to use the current account.
 * @returns a per-session key or no disk cache on hosts without a persistent profile.
 */
export async function resumeScope(
  ctx: Context, session?: string, captured?: { origin: string; token: string } | null,
): Promise<ResumeScope | undefined> {
  const profile: { dir: string } | undefined = ctx.get('profileContext')
  if (!session || !profile?.dir || !isAbsolute(profile.dir)) return
  const dir = join(profile.dir, 'qingclaw-pdf-progress')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await lstat(dir)).isDirectory()) throw new HarnessError('Invalid PDF progress directory.', 'OCR_INVALID_DIRECTORY')
  const login = captured === undefined ? await ctx.deepseekAccount.getPlatformSession() : captured
  const origin = login?.origin
  const token = login?.token
  const key = token ?? await offlineSecret(dir)
  const secret = createHmac('sha256', key).update(JSON.stringify(['qingclaw:pdf:v1', origin, session])).digest()
  return {
    dir, secret,
    async isCurrent() {
      const active = await ctx.deepseekAccount.getPlatformSession()
      return active?.token === token && active?.origin === origin
    },
  }
}

/** A database is open only for the life of the invocation. */
export class PdfProgress {
  /** Results keyed by zero-based page index in the original PDF. */
  readonly pages = new Map<number, OcrPage>()
  /** Unconfirmed requests whose billing IDs must survive retries. */
  readonly pending = new Map<string, PendingBatch>()
  /** Original PDF page count, or zero before the first checkpoint. */
  total = 0
  private lastHeader: Uint8Array | undefined

  private constructor(private readonly db: DatabaseSync, private readonly id: string, private readonly secret: Buffer) {}

  /**
   * Own the document from journal restore through the last receipt. A database
   * transaction around save alone cannot exclude a second upload in between.
   * @param scope - current account and durable session, if available.
   * @param key - source version and recognition settings.
   * @param signal - cancellation of this read.
   * @param operation - work using the checkpoint, including any submissions.
   * @returns the recognition result with the handle closed before releasing ownership.
   */
  static async use<T>(
    scope: ResumeScope | undefined, key: string, signal: AbortSignal,
    operation: (progress: PdfProgress | undefined) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted()
    if (!scope) return operation(undefined)
    // The lock filename must never expose the document encryption key.
    const name = createHmac('sha256', scope.secret).update('qingclaw:pdf:lock:v1\0').update(key).digest('hex')
    try {
      return await withFileLock(join(scope.dir, name), async () => {
        const progress = await PdfProgress.open(scope, key)
        try {
          signal.throwIfAborted()
          return await operation(progress)
        } finally {
          progress?.close()
        }
      }, { waitMs: 0, signal })
    } catch (error) {
      signal.throwIfAborted()
      // Do not queue a fresh retry of an order whose result is still unknown.
      if (error instanceof FileLockError) {
        throw new HarnessError('This PDF is already being read in another process. Wait for it to finish before retrying.',
          'OCR_CONCURRENT_READER')
      }
      throw error
    }
  }

  /**
   * Restore authenticated records for exactly one source version. Stop on damage
   * instead of assuming that an upload is safe to repeat.
   * @param scope - trusted storage location and session identity.
   * @param key - source identity, extraction mode and review requirements.
   * @returns a handle owned by the read, if durable storage is configured.
   */
  static async open(scope: ResumeScope | undefined, key: string): Promise<PdfProgress | undefined> {
    if (!scope) return
    const file = join(scope.dir, 'resume-v1.sqlite')
    for (const suffix of ['', '-journal', '-shm', '-wal']) await regular(file + suffix)
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(file, { timeout: 2_000, allowExtension: false })
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS progress ('
        + 'doc TEXT NOT NULL, slot INTEGER NOT NULL, updated INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(doc, slot))')
      const secret = createHmac('sha256', scope.secret).update(key).digest()
      const handle = new PdfProgress(db, createHmac('sha256', secret).update('index').digest('hex'), secret)
      // Evict whole documents only. Never split the order journal from its pages.
      db.prepare('DELETE FROM progress WHERE doc IN (SELECT doc FROM progress GROUP BY doc HAVING max(updated) < ?)')
        .run(Date.now() - RETENTION)
      let expected: number | undefined
      for (const row of db.prepare('SELECT slot, data FROM progress WHERE doc=?').iterate(handle.id)) {
        if (typeof row.slot !== 'number' || !(row.data instanceof Uint8Array)) throw new HarnessError('Invalid PDF checkpoint.', 'OCR_PROGRESS')
        const plain = handle.decode(row.slot, row.data)
        if (row.slot === -1) {
          handle.lastHeader = row.data
          const saved = JSON.parse(plain) as { total: number; orders: [string, PendingBatch][]; storedPages?: number }
          handle.total = saved.total
          expected = saved.storedPages
          for (const [name, batch] of saved.orders) {
            // Before retryable was recorded, a timeout and an in-flight upload had identical journals.
            const legacy = !batch.retryable && !batch.blocked && !batch.interrupted
            handle.pending.set(name, legacy ? { ...batch, blocked: true, interrupted: true } : batch)
          }
        } else {
          const page = JSON.parse(plain) as OcrPage
          if (page.index !== row.slot || typeof page.finish_reason !== 'string') throw new HarnessError('Invalid PDF page.', 'OCR_PROGRESS')
          handle.pages.set(row.slot, page)
        }
      }
      // Older headers omit the count. Even those must accompany every page.
      if ((!handle.lastHeader && handle.pages.size) || (expected !== undefined && expected !== handle.pages.size)) {
        throw new HarnessError('Missing PDF checkpoint records.', 'OCR_PROGRESS')
      }
      return handle
    } catch (cause) {
      db.close()
      throw new HarnessError('PDF progress could not be verified. Check previous orders before retrying.', 'OCR_PROGRESS', { cause })
    }
  }

  private decode(slot: number, bytes: Uint8Array): string {
    const decrypt = createDecipheriv('aes-256-gcm', this.secret, bytes.subarray(0, 12))
    decrypt.setAAD(Buffer.from(String(slot)))
    decrypt.setAuthTag(bytes.subarray(12, 28))
    return Buffer.concat([decrypt.update(bytes.subarray(28)), decrypt.final()]).toString('utf8')
  }

  /**
   * Atomically persist page results and order state. Call once before submitting
   * a paid request and once after verifying and remapping its response.
   * @param total - page count of the original document.
   * @param orders - unconfirmed billing IDs.
   * @param pages - newly processed pages, if any.
   * @param settled - page indexes covered by a verified cloud receipt, even if still flagged for review.
   */
  save(
    total: number, orders: ReadonlyMap<string, PendingBatch>, pages: readonly OcrPage[] = [], settled: readonly number[] = [],
  ): void {
    const statement = this.db.prepare('INSERT OR REPLACE INTO progress (doc, slot, updated, data) VALUES (?, ?, ?, ?)')
    const put = (slot: number, value: unknown) => {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', this.secret, iv)
      cipher.setAAD(Buffer.from(String(slot)))
      const parts = [cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]
      const encoded = Buffer.concat([iv, cipher.getAuthTag(), ...parts])
      statement.run(this.id, slot, Date.now(), encoded)
      return encoded
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const previous = this.db.prepare('SELECT data FROM progress WHERE doc=? AND slot=-1').get(this.id)?.data
      if (this.lastHeader ? !(previous instanceof Uint8Array && Buffer.from(previous).equals(this.lastHeader)) : previous !== undefined) {
        throw new HarnessError('PDF progress changed in another reader. Reopen the document.', 'OCR_CONCURRENT_READER')
      }
      // An imperfect paid response must not become a fresh order on every preview.
      for (const page of pages) if (page.finish_reason === 'stop' || settled.includes(page.index)) put(page.index, page)
      const storedPages = this.db.prepare('SELECT COUNT(*) AS n FROM progress WHERE doc=? AND slot>=0').get(this.id)?.n
      const header = put(-1, { total, orders: [...orders], storedPages })
      this.db.exec('COMMIT')
      this.lastHeader = header
    } catch (cause) {
      this.db.exec('ROLLBACK')
      throw new HarnessError('Failed to save PDF progress. Verify disk space and previous orders.', 'OCR_PROGRESS', { cause })
    }
  }

  /** Close after completion, cancellation or failure. */
  close(): void {
    this.db.close()
    this.secret.fill(0)
  }
}
