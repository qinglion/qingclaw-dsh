/** Account-scoped delivery of new Desktop failures. No scans of the local report history. */
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account/types'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { desktopFailure, desktopMetadata } from './client-diagnostics.ts'
import { QINGCLAW_DESKTOP_DISTRIBUTION } from './distribution.ts'

const origin = QINGCLAW_DESKTOP_DISTRIBUTION.services.platformOrigins.production
const endpoint = origin + '/auth-api/v0/dsh/feedback'
const interval = 60_000
const maxDelay = 15 * interval
const retention = 7 * 24 * 60 * 60 * 1000
const maxBatches = 10
const maxEvents = 30
const ownerKey = z.string().regex(/^[a-f0-9]{64}$/u)
const backoff = z.strictObject({
  owner: ownerKey, delay: z.int().min(interval).max(maxDelay), until: z.int().nonnegative(),
})
const batchSchema = z.strictObject({
  owner: ownerKey, sealed: z.boolean(), submission_id: z.uuidv4(),
  diagnostics: desktopMetadata.extend({ events: z.array(desktopFailure).min(1).max(maxEvents) }),
})
const queueSchema = z.strictObject({
  resume: ownerKey.nullable(), next: z.int().nonnegative(), batches: z.array(batchSchema).max(maxBatches),
  blocked: z.array(ownerKey).max(maxBatches).default([]),
  retries: z.array(backoff).max(maxBatches).default([]),
})
const receipt = z.object({
  code: z.literal(0), data: z.object({ biz_code: z.literal(0), biz_data: z.object({ feedback_id: z.uuidv4() }) }),
})
type Failure = z.infer<typeof desktopFailure>
type Batch = z.infer<typeof batchSchema>
type Account = { owner: string; token: string; grant: string; controller: AbortController }
type Delivery = 'accepted' | 'rejected' | 'unauthorized' | 'retry'

async function load(path: string) {
  const info = await lstat(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (!info || !info.isFile() || info.nlink !== 1 || info.size > 256 * 1024) return
  await using file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const current = await file.stat()
  if (!current.isFile() || current.nlink !== 1 || current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size) return
  const data = Buffer.alloc(current.size)
  if ((await file.read(data)).bytesRead !== data.length) return
  let parsed: unknown
  try { parsed = JSON.parse(data.toString('utf8')) } catch (_malformedQueue) { return }
  return queueSchema.safeParse(parsed).data
}

async function deliver(account: Account, batch: Batch): Promise<Delivery> {
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error', cache: 'no-store', credentials: 'omit',
    headers: { 'Content-Type': 'application/json', 'X-DSH-Auth-Token': account.token },
    body: JSON.stringify({ submission_id: batch.submission_id, category: 'diagnostic', diagnostics: batch.diagnostics }),
    signal: AbortSignal.any([account.controller.signal, AbortSignal.timeout(15_000)]),
  })
  if (!response.ok || !response.body || response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
    await response.body?.cancel().catch(() => undefined)
    if (response.status === 401 || response.status === 403) return 'unauthorized'
    if ([400, 409, 413, 415, 422].includes(response.status)) return 'rejected'
    return 'retry'
  }
  let size = 0
  const chunks: Uint8Array[] = []
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > 4096) return 'retry'
    chunks.push(chunk)
  }
  const result = receipt.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  return result.data?.data.biz_data.feedback_id === batch.submission_id ? 'accepted' : 'retry'
}

/** One writer and one in-flight HTTP request for the single-instance Desktop profile. */
export class DiagnosticUploads {
  private readonly path: string
  private readonly metadata: z.infer<typeof desktopMetadata>
  private readonly loaded: Promise<void>
  private account: Account | undefined
  private unconfirmed: { token: string; events: Failure[] } | undefined
  private resume: string | null | undefined
  private early: Failure[] = []
  private batches: Batch[] = []
  private blocked: string[] = []
  private retries: z.infer<typeof backoff>[] = []
  private next = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private sending: Promise<void> | undefined
  private writing: Promise<void> | undefined
  private dirty = false
  private stopped = false

  /**
   * @param directory - Single-instance application userData directory.
   * @param version - Running Desktop version.
   * @param enabled - A disabled launch discards the pending queue and collects no new uploads.
   */
  constructor(directory: string, version: string, enabled: boolean) {
    this.path = join(directory, 'diagnostic-uploads-v1.json')
    this.metadata = desktopMetadata.parse({ version, platform: process.platform, arch: process.arch })
    this.stopped = !enabled || !isAbsolute(directory)
    this.loaded = this.initialize().catch(() => {
      this.stop()
      console.warn('Desktop automatic diagnostics: local queue unavailable')
    })
  }

  private async initialize(): Promise<void> {
    if (!isAbsolute(this.path)) return
    if (this.stopped) {
      await rm(this.path, { force: true })
      return
    }
    const saved = await load(this.path)
    this.blocked = saved?.blocked ?? []
    this.retries = (saved?.retries ?? []).map(item => ({ ...item, until: Math.min(item.until, Date.now() + maxDelay) }))
    this.next = Math.min(saved?.next ?? 0, Date.now() + interval)
    this.batches = [...(saved?.batches ?? []), ...this.batches].slice(-maxBatches)
    if (this.resume === undefined) this.resume = saved?.resume ?? null
    if (saved?.resume) {
      for (const event of this.early) this.append(saved.resume, event)
    }
    this.early = []
    if (saved || this.batches.length) this.changed()
    this.schedule()
  }

  /**
   * @param session - Current private Host credential. Host termination also publishes null.
   */
  setSession(session: PlatformSession | null): void {
    if (this.stopped) return
    const pending = this.unconfirmed
    const owner = session?.origin === origin && session.userId && session.token
      ? createHash('sha256').update(JSON.stringify([origin, session.userId])).digest('hex') : undefined
    if (owner && this.account?.owner === owner && this.account.token === session?.token) return
    this.pause()
    if (!session) return
    if (!owner) {
      if (session.origin !== origin || !session.token) { this.signOut(); return }
      // The Host publishes a credential before its profile query identifies the owner.
      this.unconfirmed = pending?.token === session.token ? pending : { token: session.token, events: [] }
      return
    }
    const grant = createHash('sha256').update(JSON.stringify([owner, session.token])).digest('hex')
    this.account = { owner, token: session.token, grant, controller: new AbortController() }
    this.resume = owner
    if (pending?.token === session.token) {
      for (const event of pending.events) this.append(owner, event)
    }
    this.changed()
    void this.loaded.then(() => { this.schedule() })
  }

  /** An explicit logout also clears the startup recovery hint. Pending batches keep their original owner. */
  signOut(): void {
    if (this.stopped) return
    this.pause()
    this.resume = null
    this.early = []
    this.changed()
  }

  /** @param event - A new failure from ClientDiagnostics after its allowlist projection. */
  record(event: Failure): void {
    if (this.stopped) return
    if (this.unconfirmed) {
      this.unconfirmed.events.push(event)
      if (this.unconfirmed.events.length > maxEvents) this.unconfirmed.events.shift()
      return
    }
    let owner = this.account?.owner
    if (!owner) {
      // A Host crash clears the credential before the fatal error is delivered.
      // Only startup, restart verification and crash facts can use a previously authenticated owner.
      if (event.category !== 'startup' && event.category !== 'crash' && event.error_code !== 'RESTART_VERSION_MISMATCH') return
      if (this.resume === undefined) {
        if (this.early.length < maxEvents) this.early.push(event)
        this.changed()
        return
      }
      if (!this.resume) return
      owner = this.resume
    }
    this.append(owner, event)
    this.changed()
    this.schedule()
  }

  private append(owner: string, event: Failure): void {
    const last = this.batches.at(-1)
    if (last && last.owner === owner && !last.sealed && last.diagnostics.events.length < maxEvents
      && last.diagnostics.version === this.metadata.version && last.diagnostics.platform === this.metadata.platform
      && last.diagnostics.arch === this.metadata.arch) {
      last.diagnostics.events.push(event)
      return
    }
    this.batches.push({ owner, sealed: false, submission_id: randomUUID(), diagnostics: { ...this.metadata, events: [event] } })
    if (this.batches.length > maxBatches) this.batches.shift()
  }

  private prune(): void {
    const now = Date.now()
    this.batches = this.batches.filter(batch => batch.diagnostics.events.every(event => event.at >= now - retention && event.at <= now))
    this.retries = this.retries.filter(retry => this.batches.some(batch => batch.owner === retry.owner))
  }

  private changed(): void {
    if (this.stopped) return
    this.dirty = true
    this.writing ??= this.persist().catch(() => {
      this.stop()
      console.warn('Desktop automatic diagnostics: could not save pending failures')
    }).finally(() => {
      this.writing = undefined
      if (this.dirty) this.changed()
    })
  }

  private async persist(): Promise<void> {
    await this.loaded
    while (this.dirty) {
      this.dirty = false
      this.prune()
      const data = JSON.stringify({
        resume: this.resume ?? null, next: this.next, batches: this.batches, blocked: this.blocked, retries: this.retries,
      })
      await writeFileAtomic(this.path, data, { mode: 0o600, dirMode: 0o700, durable: true })
    }
  }

  /** @returns Once the pending local queue writes settle. Never waits for a network response. */
  async flush(): Promise<void> {
    await this.loaded
    while (this.writing) await this.writing
  }

  private delay(account: Account): number {
    const retry = this.retries.find(item => item.owner === account.owner)
    return Math.max(this.next, retry?.until ?? 0) - Date.now()
  }

  private schedule(): void {
    const account = this.account
    if (this.stopped || !account || this.timer || this.sending || this.blocked.includes(account.grant)
      || !this.batches.some(batch => batch.owner === account.owner)) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.sending = this.send(account).finally(() => {
        this.sending = undefined
        this.schedule()
      })
    }, Math.max(5000, this.delay(account)))
    this.timer.unref()
  }

  private async send(account: Account): Promise<void> {
    await this.loaded
    if (this.account !== account || this.blocked.includes(account.grant) || this.delay(account) > 0) return
    this.prune()
    const batch = this.batches.find(item => item.owner === account.owner)
    if (!batch) { this.changed(); return }
    // Never append to a possibly accepted batch. Persist the ID and payload before the first attempt.
    batch.sealed = true
    this.next = Date.now() + interval
    this.changed()
    await this.flush()
    if (this.account !== account || !this.batches.includes(batch)) return
    const result = await deliver(account, batch).catch(() => 'retry' as const)
    if (this.account !== account || !this.batches.includes(batch)) return
    const previous = this.retries.find(item => item.owner === account.owner)
    this.retries = this.retries.filter(item => item.owner !== account.owner)
    if (result === 'unauthorized') {
      // A restarted Host may publish the same rejected credential again.
      this.blocked = [...this.blocked, account.grant].slice(-maxBatches)
    } else {
      this.batches = this.batches.filter(item => item !== batch)
      if (result === 'retry') {
        const delay = Math.min(maxDelay, Math.max(interval, (previous?.delay ?? 0) * 2))
        this.retries.push({ owner: account.owner, delay, until: Date.now() + delay })
        this.batches.push(batch)
      }
    }
    this.changed()
  }

  private pause(): void {
    this.account?.controller.abort()
    this.account = undefined
    this.unconfirmed = undefined
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private stop(): void {
    this.stopped = true
    this.pause()
  }

  /** @returns After cancellation and a bounded wait for local persistence during shutdown. */
  async close(): Promise<void> {
    this.stop()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all([this.flush(), this.sending]),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 500) }),
      ])
    } finally { clearTimeout(timer) }
  }
}
