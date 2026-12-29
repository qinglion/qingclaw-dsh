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
  /** Document and read settings before appending the gateway capability. */
  readonly orderKey?: string
  /** Exact keys reconstructed only from configured historical OCR declarations. */
  readonly previousKeys?: readonly string[]
  /** Same original file and login even when the caller switches between automatic and cloud reads. */
  readonly legacyFileKey?: string
  /** Earlier profile entries cannot belong to a newly created conversation. */
  readonly sessionCreatedAt?: number
  /** Local reads register their own checkpoints but never request paid recognition. */
  readonly localOnly?: boolean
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

/**
 * Keep completed results specific to the capability while identifying orders across capability changes.
 * @param parts - document, account scope and explicit recognition settings.
 * @param capability - optional model and revision.
 * @returns The original cache key and the shared order key.
 */
export function pdfProgressKeys(parts: readonly unknown[], capability?: string): { key: string; orderKey: string } {
  const orderKey = JSON.stringify(parts)
  return { key: capability ? JSON.stringify([...parts, capability]) : orderKey, orderKey }
}

function documentIdentity(scope: ResumeScope, key: string) {
  const secret = createHmac('sha256', scope.secret).update(key).digest()
  return { secret, id: createHmac('sha256', secret).update('index').digest('hex') }
}

function seal(secret: Buffer, aad: Buffer, value: unknown): Buffer {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', secret, iv)
  cipher.setAAD(aad)
  const parts = [cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]
  return Buffer.concat([iv, cipher.getAuthTag(), ...parts])
}

function decode(secret: Buffer, aad: Buffer, bytes: Uint8Array): string {
  const decrypt = createDecipheriv('aes-256-gcm', secret, bytes.subarray(0, 12))
  decrypt.setAAD(aad)
  decrypt.setAuthTag(bytes.subarray(12, 28))
  return Buffer.concat([decrypt.update(bytes.subarray(28)), decrypt.final()]).toString('utf8')
}

// An index entry can protect ranges only for the exact journal that recorded them.
function orderTag(owner: string, header: Uint8Array) {
  return Buffer.concat([Buffer.from('orders:v1:' + owner + ':'), header])
}

/** A database is open only for the life of the invocation. */
export class PdfProgress {
  /** Results keyed by zero-based page index in the original PDF. */
  readonly pages = new Map<number, OcrPage>()
  /** Unconfirmed requests whose billing IDs must survive retries. */
  readonly pending = new Map<string, PendingBatch>()
  /** Only protected original page ranges, never another capability's text or order IDs. */
  readonly otherOrders: Pick<PendingBatch, 'indexes'>[] = []
  /** Original PDF page count, or zero before the first checkpoint. */
  total = 0
  private lastHeader: Uint8Array | undefined
  private reviewSince: number | undefined
  private approved = new Set<number>()
  private savedOrders = new Map<string, string>()
  /** Historical page indexes requiring confirmation, or all uncached pages when an older record cannot be matched. */
  legacyReview: ReadonlySet<number> | 'unknown' | undefined

  private reviewPages(): ReadonlySet<number> | 'unknown' | undefined {
    if (this.reviewSince === undefined || !this.legacyFile) return
    const unknown = this.db.prepare('SELECT 1 FROM progress p LEFT JOIN pdf_verified v ON v.owner=p.doc'
      + ' WHERE p.slot=-1 AND p.updated>=? AND (v.header IS NULL OR v.header<>p.data OR (v.family IS NOT NULL'
      + ' AND NOT EXISTS (SELECT 1 FROM pdf_orders o WHERE o.family=v.family AND o.owner=p.doc)))'
      + ' UNION ALL SELECT 1 FROM progress p WHERE p.slot>=0 AND p.updated>=? AND NOT EXISTS'
      + ' (SELECT 1 FROM progress h WHERE h.doc=p.doc AND h.slot=-1) LIMIT 1')
      .get(this.reviewSince, this.reviewSince)
    if (unknown) return 'unknown'
    // Previously completed pages may be billable again. Never reuse their text across versions.
    const pages = new Set<number>()
    const prior = this.db.prepare('SELECT p.slot FROM pdf_verified v JOIN progress p ON p.doc=v.owner'
      + ' WHERE v.legacy=? AND v.owner<>? AND p.slot>=0')
    for (const { slot } of prior.iterate(this.legacyFile.id, this.id)) {
      if (typeof slot !== 'number') throw new HarnessError('Invalid PDF page index.', 'OCR_PROGRESS')
      pages.add(slot)
    }
    return pages.size ? pages : undefined
  }

  /** Authorize only the selected pages for this live read.
   * @param indexes - Zero-based original pages explicitly approved by the user.
   */
  approveLegacyRead(indexes: readonly number[]): void {
    this.approved = new Set(indexes)
  }

  private checkNewOrders(total: number, orders: ReadonlyMap<string, PendingBatch>) {
    const fresh = [...orders].filter(([name, order]) => this.savedOrders.get(name) !== order.id)
    if (!fresh.length) return
    const review = this.reviewPages()
    if (!review) return
    const held = (index: number) => !this.approved.has(index) && (review === 'unknown' || review.has(index))
    for (const [, { indexes }] of fresh) {
      const covered = indexes.length ? indexes : Array.from({ length: total }, (_, index) => index)
      if (!covered.length || covered.some(held)) {
        throw new HarnessError('Check previous PDF orders before starting a new upload.', 'OCR_PROGRESS')
      }
    }
  }

  private constructor(
    private readonly db: DatabaseSync, private readonly id: string, private readonly secret: Buffer,
    private readonly base: ReturnType<typeof documentIdentity>,
    private readonly legacyFile: ReturnType<typeof documentIdentity> | undefined,
  ) {}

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
    const lock = (value: string) => join(scope.dir,
      createHmac('sha256', scope.secret).update('qingclaw:pdf:lock:v1\0').update(value).digest('hex'))
    const read = async () => {
      const progress = await PdfProgress.open(scope, key)
      try {
        signal.throwIfAborted()
        return await operation(progress)
      } finally {
        progress?.close()
      }
    }
    const base = scope.orderKey ?? key
    const options = { waitMs: 0, signal }
    try {
      // Retain the exact lock too, for readers using the previous version.
      return await withFileLock(lock(base), () => base === key ? read() : withFileLock(lock(key), read, options), options)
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
        + 'doc TEXT NOT NULL, slot INTEGER NOT NULL, updated INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(doc, slot));'
        + 'CREATE TABLE IF NOT EXISTS pdf_orders (family TEXT NOT NULL, owner TEXT NOT NULL, data BLOB NOT NULL,'
        + ' PRIMARY KEY(family, owner));'
        + 'CREATE TABLE IF NOT EXISTS pdf_verified (owner TEXT PRIMARY KEY, header BLOB NOT NULL, family TEXT, legacy TEXT, pending BLOB)')
      const exact = documentIdentity(scope, key)
      const handle = new PdfProgress(db, exact.id, exact.secret, documentIdentity(scope, scope.orderKey ?? key),
        scope.orderKey !== undefined ? documentIdentity(scope, scope.legacyFileKey ?? scope.orderKey) : undefined)
      // Evict each document and its order ranges together. Backfilling a legacy order must not extend retention.
      const expired = ' IN (SELECT doc FROM progress GROUP BY doc HAVING max(updated) < ?)'
      const cutoff = Date.now() - RETENTION
      db.exec('BEGIN IMMEDIATE')
      db.prepare('DELETE FROM pdf_orders WHERE owner' + expired).run(cutoff)
      db.prepare('DELETE FROM pdf_verified WHERE owner' + expired).run(cutoff)
      db.prepare('DELETE FROM progress WHERE doc' + expired).run(cutoff)
      db.exec('COMMIT')
      let expected: number | undefined
      for (const row of db.prepare('SELECT slot, data FROM progress WHERE doc=?').iterate(handle.id)) {
        if (typeof row.slot !== 'number' || !(row.data instanceof Uint8Array)) throw new HarnessError('Invalid PDF checkpoint.', 'OCR_PROGRESS')
        const plain = decode(exact.secret, Buffer.from(String(row.slot)), row.data)
        if (row.slot === -1) {
          handle.lastHeader = row.data
          const saved = JSON.parse(plain) as { total: number; orders: [string, PendingBatch][]; storedPages?: number }
          handle.total = saved.total
          expected = saved.storedPages
          for (const [name, batch] of saved.orders) {
            // Before retryable was recorded, a timeout and an in-flight upload had identical journals.
            const legacy = !batch.retryable && !batch.blocked && !batch.interrupted
            handle.savedOrders.set(name, batch.id)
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
      // Keep potentially large page decryption outside the write transaction.
      db.exec('BEGIN IMMEDIATE')
      handle.verifyHeader()
      if (scope.orderKey !== undefined && !scope.localOnly) {
        const created = scope.sessionCreatedAt
        handle.reviewSince = created !== undefined && Number.isSafeInteger(created) && created > 0 && created <= Date.now()
          ? created : 0
        for (const previous of new Set(scope.previousKeys)) {
          if (previous !== key && previous !== scope.orderKey) handle.registerPrevious(scope, previous)
        }
      }
      if (handle.lastHeader) handle.indexOrders(handle.pending, handle.lastHeader)
      handle.otherOrders.push(...handle.readOrders())
      handle.legacyReview = handle.reviewPages()
      db.exec('COMMIT')
      return handle
    } catch (cause) {
      db.close()
      throw new HarnessError('PDF progress could not be verified. Check previous orders before retrying.', 'OCR_PROGRESS', { cause })
    }
  }

  private verifyHeader() {
    const previous = this.db.prepare('SELECT data FROM progress WHERE doc=? AND slot=-1').get(this.id)?.data
    if (this.lastHeader ? !(previous instanceof Uint8Array && Buffer.from(previous).equals(this.lastHeader)) : previous !== undefined) {
      throw new HarnessError('PDF progress changed in another reader. Reopen the document.', 'OCR_CONCURRENT_READER')
    }
  }

  // Keep the exact sealed header as a change detector. An older client can write
  // a new header without updating either table, even after the initial upgrade.
  private markVerified(
    owner: string, header: Uint8Array, ranges: Pick<PendingBatch, 'indexes'>[], writing = false,
  ) {
    if (!this.legacyFile) return
    const old = this.db.prepare('SELECT header, legacy FROM pdf_verified WHERE owner=?').get(owner)
    if (old?.header instanceof Uint8Array && Buffer.from(old.header).equals(header)) return
    // A header first seen on read predates the guard. Remember only page ranges
    // across changes of read mode. Never share results or order IDs between modes.
    const legacy = !writing || !!old?.legacy
    const pending = legacy && ranges.length ? seal(this.legacyFile.secret, orderTag(owner, header), ranges) : null
    const family = this.base.id !== owner && ranges.length ? this.base.id : null
    this.db.prepare('INSERT OR REPLACE INTO pdf_verified (owner, header, family, legacy, pending) VALUES (?, ?, ?, ?, ?)')
      .run(owner, header, family, legacy ? this.legacyFile.id : null, pending)
  }

  private indexOrders(orders: ReadonlyMap<string, PendingBatch>, header: Uint8Array, owner = this.id, writing = false) {
    const ranges = [...orders.values()].map(({ indexes }) => ({ indexes }))
    this.markVerified(owner, header, ranges, writing)
    if (this.base.id === owner) return
    if (!ranges.length) {
      this.db.prepare('DELETE FROM pdf_orders WHERE family=? AND owner=?').run(this.base.id, owner)
      return
    }
    const data = seal(this.base.secret, orderTag(owner, header), ranges)
    this.db.prepare('INSERT OR REPLACE INTO pdf_orders (family, owner, data) VALUES (?, ?, ?)')
      .run(this.base.id, owner, data)
  }

  // Read just the authenticated order header, never another capability's text.
  private headerFor({ id, secret }: ReturnType<typeof documentIdentity>) {
    const row = this.db.prepare('SELECT slot, data FROM progress WHERE doc=? ORDER BY slot LIMIT 1').get(id)
    if (!row) return
    if (row.slot !== -1 || !(row.data instanceof Uint8Array)) throw new HarnessError('Missing PDF header.', 'OCR_PROGRESS')
    const plain = decode(secret, Buffer.from('-1'), row.data)
    const saved = JSON.parse(plain) as { orders: [string, PendingBatch][]; storedPages?: number }
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM progress WHERE doc=? AND slot>=0').get(id)?.n
    if (saved.storedPages !== undefined && saved.storedPages !== count) {
      throw new HarnessError('Missing PDF checkpoint records.', 'OCR_PROGRESS')
    }
    return { data: row.data, orders: new Map(saved.orders) }
  }

  private registerPrevious(scope: ResumeScope, key: string) {
    const previous = documentIdentity(scope, key)
    try {
      const row = this.headerFor(previous)
      if (!row) return
      // An existing index must pass its normal integrity check in readOrders.
      if (this.db.prepare('SELECT 1 FROM pdf_orders WHERE family=? AND owner=?').get(this.base.id, previous.id)) return
      this.indexOrders(row.orders, row.data, previous.id)
    } finally {
      previous.secret.fill(0)
    }
  }

  private readOrders() {
    const { id, secret } = this.base
    const ranges: Pick<PendingBatch, 'indexes'>[] = []
    if (id !== this.id) {
      const row = this.headerFor(this.base)
      if (row) {
        const held = [...row.orders.values()].map(({ indexes }) => ({ indexes }))
        this.markVerified(id, row.data, held)
        ranges.push(...held)
      }
    }
    const rows = this.db.prepare('SELECT owner, o.data, p.data AS header FROM pdf_orders o'
      + ' LEFT JOIN progress p ON p.doc=o.owner AND p.slot=-1 WHERE family=? AND owner<>?')
    for (const row of rows.iterate(id, this.id)) {
      if (typeof row.owner !== 'string' || !(row.data instanceof Uint8Array) || !(row.header instanceof Uint8Array)) {
        throw new HarnessError('Missing PDF order journal.', 'OCR_PROGRESS')
      }
      const plain = decode(secret, orderTag(row.owner, row.header), row.data)
      const held = JSON.parse(plain) as Pick<PendingBatch, 'indexes'>[]
      this.markVerified(row.owner, row.header, held)
      ranges.push(...held)
    }
    if (this.legacyFile && this.reviewSince !== undefined) {
      const prior = this.db.prepare('SELECT v.owner, v.pending, p.data FROM pdf_verified v'
        + ' LEFT JOIN progress p ON p.doc=v.owner AND p.slot=-1'
        + ' WHERE v.legacy=? AND v.pending IS NOT NULL AND v.owner<>? AND v.family IS NOT ?')
      for (const row of prior.iterate(this.legacyFile.id, id, id)) {
        if (typeof row.owner !== 'string' || !(row.pending instanceof Uint8Array) || !(row.data instanceof Uint8Array)) {
          throw new HarnessError('Missing historical PDF order journal.', 'OCR_PROGRESS')
        }
        const plain = decode(this.legacyFile.secret, orderTag(row.owner, row.data), row.pending)
        ranges.push(...JSON.parse(plain) as Pick<PendingBatch, 'indexes'>[])
      }
    }
    return ranges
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
      const encoded = seal(this.secret, Buffer.from(String(slot)), value)
      statement.run(this.id, slot, Date.now(), encoded)
      return encoded
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.verifyHeader()
      if (orders.size) {
        this.checkNewOrders(total, orders)
        for (const other of this.readOrders()) {
          const protectedPages = new Set(other.indexes)
          for (const { indexes } of orders.values()) {
            if (!indexes.length || !protectedPages.size || indexes.some(i => protectedPages.has(i))) {
              throw new HarnessError('Another PDF order covers these pages.', 'OCR_CONCURRENT_READER')
            }
          }
        }
      }
      // An imperfect paid response must not become a fresh order on every preview.
      for (const page of pages) if (page.finish_reason === 'stop' || settled.includes(page.index)) put(page.index, page)
      const storedPages = this.db.prepare('SELECT COUNT(*) AS n FROM progress WHERE doc=? AND slot>=0').get(this.id)?.n
      const header = put(-1, { total, orders: [...orders], storedPages })
      this.indexOrders(orders, header, this.id, true)
      this.db.exec('COMMIT')
      this.lastHeader = header
      this.savedOrders = new Map([...orders].map(([name, order]) => [name, order.id]))
    } catch (cause) {
      this.db.exec('ROLLBACK')
      throw new HarnessError('Failed to save PDF progress. Verify disk space and previous orders.', 'OCR_PROGRESS', { cause })
    }
  }

  /** Close after completion, cancellation or failure. */
  close(): void {
    this.db.close()
    this.secret.fill(0)
    this.base.secret.fill(0)
    this.legacyFile?.secret.fill(0)
  }
}
