/** Desktop-owned, local diagnostics. Only projected facts cross into history and exported reports. */
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open } from 'node:fs/promises'
import { release } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { z } from 'zod'

const maxBytes = 5 * 1024 * 1024
const retentionMs = 7 * 24 * 60 * 60 * 1000
const version = z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc|dev|nightly|preview)(?:\.\d{1,10}){0,6})?$/u).catch('unknown')
const errorCode = z.enum([
  'EACCES', 'EPERM', 'ENOSPC', 'EBUSY', 'EIO', 'EROFS', 'ENOENT', 'EMFILE', 'ENOTDIR', 'EEXIST',
  'EINVAL', 'ENOMEM', 'ENFILE', 'EAGAIN', 'TRANSPORT', 'TIMEOUT', 'SERVER', 'INVALID_RESPONSE', 'TOOL_TIMEOUT',
  'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED', 'EADDRINUSE',
  'ERR_INTERNET_DISCONNECTED', 'ERR_CONNECTION_RESET', 'ERR_CONNECTION_CLOSED', 'ERR_NAME_NOT_RESOLVED',
  'ERR_CONNECTION_TIMED_OUT', 'ERR_UPDATER_INVALID_SIGNATURE', 'ERR_UPDATER_SIGNATURE_UNVERIFIABLE',
  'ERR_UPDATER_CHECKSUM_MISMATCH', 'ERR_CHECKSUM_MISMATCH', 'ERR_UPDATER_INVALID_UPDATE_INFO',
  'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND', 'ERR_UPDATER_NO_FILES_PROVIDED', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
  'DESKTOP_UPDATE_STAGE_FAILED', 'RESTART_VERSION_MISMATCH', 'ABORT_ERR', 'UNCLASSIFIED',
  'management-required', 'unaddressable', 'unknown-plugin', 'invalid-spec', 'already-installed', 'ambiguous-install',
  'not-bundle', 'not-removable', 'stop-profile', 'bundle-in-use', 'stale-approval', 'incompatible-version',
  'unsupported-platform', 'unexpected-package', 'operation-error',
])
const signatureStatus = z.enum([
  'valid', 'invalid-signature', 'signature-error', 'publisher-mismatch', 'path-mismatch', 'launch-failed', 'timeout', 'command-failed', 'invalid-output',
])
const phase = z.enum([
  'start', 'ready', 'main', 'renderer', 'web-boot', 'host', 'check', 'download', 'verify', 'reverify', 'inspect', 'stage',
  'install', 'restart', 'enable', 'remove', 'ocr', 'network', 'configuration',
])
const category = z.enum(['update', 'startup', 'crash', 'plugin', 'ocr', 'network'])
const outcome = z.enum(['started', 'succeeded', 'failed', 'cancelled'])
const signal = z.enum(['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGSEGV', 'SIGABRT', 'SIGILL', 'SIGBUS', 'SIGBREAK', 'SIGHUP', 'SIGQUIT'])
const exitCode = z.int().min(-2147483648).max(4294967295)

// The same allowlist applies to the durable reader and to values derived from foreign failures.
const entrySchema = z.object({
  id: z.uuidv4(), category, at: z.int().nonnegative().max(8640000000000000), phase, outcome,
  version, targetVersion: version.optional(), launchedVersion: version.optional(),
  platform: z.enum(['darwin', 'win32', 'linux', 'unknown']).catch('unknown'),
  arch: z.enum(['x64', 'arm64', 'ia32', 'arm', 'riscv64', 'unknown']).catch('unknown'),
  kernel: z.string().regex(/^\d{1,6}(?:\.\d{1,6}){0,3}$/u).catch('unknown'),
  electron: version, node: version,
  durationMs: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().catch(undefined),
  errorCode: errorCode.optional().catch('UNCLASSIFIED'), exitCode: exitCode.optional().catch(undefined),
  signal: signal.optional().catch(undefined),
  spawned: z.boolean().optional(), timedOut: z.boolean().optional(), killed: z.boolean().optional(),
  authenticodeStatus: z.int().min(0).max(6).optional().catch(undefined),
  signatureStatus: signatureStatus.optional(), signatureValid: z.boolean().optional(), publisherMatched: z.boolean().optional(),
})

type Entry = z.infer<typeof entrySchema>

/** Allowlist for a saved or transmitted failure. No unstructured fields pass through. */
export const desktopFailure = z.strictObject({
  operation_id: z.uuidv4(), at: entrySchema.shape.at, category, phase, outcome: z.literal('failed'),
  version, error_code: errorCode, target_version: version.optional(), exit_code: exitCode.optional(),
  duration_ms: z.int().nonnegative().optional(),
})

/** Desktop metadata captured when a diagnostic batch is first created. */
export const desktopMetadata = z.strictObject({
  version, platform: entrySchema.shape.platform, arch: entrySchema.shape.arch,
})

function failure(entry: Entry): z.infer<typeof desktopFailure> {
  return {
    operation_id: entry.id, at: entry.at, category: entry.category, phase: entry.phase, outcome: 'failed',
    version: entry.version, error_code: entry.errorCode ?? 'UNCLASSIFIED',
    ...(entry.targetVersion !== undefined && { target_version: entry.targetVersion }),
    ...(entry.exitCode !== undefined && { exit_code: entry.exitCode }),
    ...(entry.durationMs !== undefined && { duration_ms: Math.round(entry.durationMs) }),
  }
}
/** Reports distinguish absence of an observation from an explicit negative result. */
export interface ClientDiagnosticEvent {
  readonly phase: Entry['phase']
  readonly outcome: Entry['outcome']
  readonly targetVersion?: string
  readonly durationMs?: number
  /** Only structured process fields and known codes are read. The original error is never persisted. */
  readonly error?: unknown
  readonly errorCode?: string
  readonly exitCode?: number
  readonly signal?: string
  readonly spawned?: boolean
  readonly timedOut?: boolean
  readonly killed?: boolean
  readonly authenticodeStatus?: number
  readonly signatureStatus?: Entry['signatureStatus']
  readonly signatureValid?: boolean
  readonly publisherMatched?: boolean
}

/** One operation, represented by its latest milestone and a shareable plain-text timeline. */
export interface ClientDiagnosticReport {
  readonly id: string
  readonly category: Entry['category']
  readonly time: string
  readonly version: string
  readonly targetVersion?: string
  readonly phase: Entry['phase']
  readonly failed: boolean
  readonly text: string
}

function processFacts(error: unknown) {
  try {
    if (typeof error !== 'object' || error === null) return {}
    const code = 'code' in error ? error.code : undefined
    const signal = 'signal' in error ? error.signal : undefined
    return {
      errorCode: typeof code === 'string' ? code : undefined,
      exitCode: typeof code === 'number' ? code : undefined,
      signal: typeof signal === 'string' ? signal : undefined,
      killed: 'killed' in error && typeof error.killed === 'boolean' ? error.killed : undefined,
    }
  } catch (_unreadableError) {
    // Errors supplied by third-party code can throw while reading their properties.
    return {}
  }
}

function renderReport(entries: readonly [Entry, ...Entry[]], incomplete: boolean): ClientDiagnosticReport {
  const last = entries.at(-1) ?? entries[0]
  const failedEvent = entries.findLast(item => item.outcome === 'failed')
  const time = new Date(last.at).toISOString()
  const header = [
    'QingClaw desktop diagnostics',
    `operation=${last.id} category=${last.category} time=${time}`,
    `version=${last.version} targetVersion=${last.targetVersion ?? 'unknown'}`,
    `platform=${last.platform} kernel=${last.kernel} arch=${last.arch} electron=${last.electron} node=${last.node}`,
    `lastPhase=${last.phase} outcome=${last.outcome}`,
  ]
  if (failedEvent) header.push(`failurePhase=${failedEvent.phase} errorCode=${failedEvent.errorCode ?? 'UNCLASSIFIED'}`)
  if (incomplete || entries[0].phase !== 'start') header.push('History may be incomplete.')
  const lines = entries.map((item) => {
    const values: string[] = [new Date(item.at).toISOString(), item.phase, item.outcome]
    for (const key of ['durationMs', 'errorCode', 'spawned', 'exitCode', 'signal', 'killed', 'timedOut',
      'signatureStatus', 'authenticodeStatus', 'signatureValid', 'publisherMatched', 'launchedVersion'] as const) {
      if (item[key] !== undefined) values.push(`${key}=${String(item[key])}`)
    }
    return values.join('  ')
  })
  return {
    id: last.id, category: last.category, time, version: last.version,
    ...(last.targetVersion === undefined ? {} : { targetVersion: last.targetVersion }),
    phase: last.phase, failed: failedEvent !== undefined,
    text: [...header, '', 'Timeline (UTC). Omitted fields were not recorded.', ...lines, ''].join('\r\n'),
  }
}

function row(entry: Entry) {
  const line = JSON.stringify(entry) + '\n'
  return { entry, line, bytes: Buffer.byteLength(line) }
}
type Row = ReturnType<typeof row>

/** One writer per Desktop process. Memory remains available when the local history cannot be saved. */
export class ClientDiagnostics {
  private readonly file: string
  private readonly version: string
  private readonly loaded: Promise<void>
  private writing: Promise<void> | undefined
  private history: Row[] = []
  private bytes = 0
  private committed = 0
  private replace = false
  private unavailable = false
  private incomplete = false
  private restart: Entry | undefined

  /**
   * @param directory - Electron's application logs directory. Only the diagnostics subdirectory is used.
   * @param appVersion - Running version. Unrecognized version formats are recorded as unknown.
   * @param onFailure - Receives only new projected failures. Restored history never triggers delivery.
   */
  constructor(directory: string, appVersion: string, private readonly onFailure?: (event: z.infer<typeof desktopFailure>) => void) {
    this.version = version.parse(appVersion)
    const root = join(directory, 'client-diagnostics')
    this.file = join(root, 'history-v1.jsonl')
    this.loaded = this.restore(root).catch(() => { this.unavailable = true })
    this.schedule()
  }

  /**
   * @param kind - Desktop subsystem responsible for the operation.
   * @param targetVersion - Expected update target, omitted until a check identifies one.
   * @returns A random per-operation identifier, unrelated to device, account or session identifiers.
   */
  start(kind: Entry['category'], targetVersion?: string): string {
    const id = randomUUID()
    const initial = entrySchema.safeParse({
      id, category: kind, version: this.version, targetVersion, phase: 'start', outcome: 'started', at: Date.now(),
      platform: process.platform, arch: process.arch, kernel: release().split('-')[0],
      electron: process.versions.electron, node: process.versions.node,
    })
    if (initial.success) this.add(initial.data)
    return id
  }

  /**
   * @param id - Identifier from start(). Events for expired or missing attempts are ignored.
   * @param event - One observation. Missing process facts remain unknown.
   */
  record(id: string, event: ClientDiagnosticEvent): void {
    const previous = this.history.findLast(item => item.entry.id === id)?.entry
    if (!previous) return
    const facts = processFacts(event.error)
    const code = event.errorCode ?? facts.errorCode
    const result = entrySchema.safeParse({
      id, category: previous.category, version: previous.version, platform: previous.platform, arch: previous.arch,
      kernel: previous.kernel, electron: previous.electron, node: previous.node, at: Date.now(),
      targetVersion: event.targetVersion ?? previous.targetVersion, phase: event.phase, outcome: event.outcome,
      durationMs: event.durationMs, errorCode: code ?? (event.outcome === 'failed' ? 'UNCLASSIFIED' : undefined),
      exitCode: event.exitCode ?? facts.exitCode, signal: event.signal ?? facts.signal,
      killed: event.killed ?? facts.killed, spawned: event.spawned, timedOut: event.timedOut,
      authenticodeStatus: event.authenticodeStatus,
      signatureStatus: event.signatureStatus, signatureValid: event.signatureValid, publisherMatched: event.publisherMatched,
    })
    if (result.success) this.add(result.data)
  }

  /** @returns Once the most recent unfinished installer handoff has been compared with this launch. */
  async resumeRestart(): Promise<void> {
    await this.loaded
    const latest = this.restart
    this.restart = undefined
    if (!latest || latest.at < Date.now() - retentionMs
      || !latest.targetVersion || latest.targetVersion === 'unknown' || this.version === 'unknown') return
    const matched = latest.targetVersion === this.version
    const { id, category, version, targetVersion, platform, arch, kernel, electron, node } = latest
    this.add({ id, category, version, targetVersion, platform, arch, kernel, electron, node,
      at: Date.now(), launchedVersion: this.version, phase: 'restart',
      outcome: matched ? 'succeeded' : 'failed', errorCode: matched ? undefined : 'RESTART_VERSION_MISMATCH' })
  }

  /** @returns The most recent failures for local review, including records still awaiting a disk write. */
  async feedbackSnapshot() {
    await this.loaded
    this.prune()
    this.schedule()
    const events = []
    const now = Date.now()
    for (let i = this.history.length - 1; i >= 0 && events.length < 30; i--) {
      const entry = this.history[i]?.entry
      if (!entry || entry.outcome !== 'failed' || entry.at > now || entry.at < now - retentionMs) continue
      events.push(failure(entry))
    }
    return { ...desktopMetadata.parse({ version: this.version, platform: process.platform, arch: process.arch }), events: events.reverse() }
  }

  /** @returns All retained operations, most recently active first. Reading never transmits a report. */
  async reports(): Promise<ClientDiagnosticReport[]> {
    await this.loaded
    this.prune()
    this.schedule()
    const groups = new Map<string, [Entry, ...Entry[]]>()
    for (const { entry } of this.history) {
      const group = groups.get(entry.id)
      group?.push(entry)
      groups.delete(entry.id)
      groups.set(entry.id, group ?? [entry])
    }
    return [...groups.values()].reverse().map(group => renderReport(group, this.unavailable || this.incomplete))
  }

  /** @returns Once pending writes settle, including a failed writer's switch to memory only. */
  async flush(): Promise<void> {
    while (this.writing) await this.writing
  }

  /**
   * @param timeoutMs - Maximum extra time to wait before closing the application.
   * @returns Whether outstanding records reached disk before the deadline.
   */
  async drain(timeoutMs = 500): Promise<boolean> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || this.unavailable) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        this.flush().then(() => !this.unavailable),
        new Promise<false>((resolve) => { timer = setTimeout(() => { resolve(false) }, timeoutMs) }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  private add(entry: Entry): void {
    const item = row(entry)
    this.history.push(item)
    this.bytes += item.bytes
    this.prune()
    this.schedule()
    if (entry.outcome === 'failed') this.onFailure?.(failure(entry))
  }

  private prune(): void {
    const oldest = Date.now() - retentionMs
    // Leave room after a size rotation so normal traffic can append without rewriting the whole file.
    const budget = this.bytes > maxBytes ? maxBytes * 0.8 : maxBytes
    let removed = 0
    for (const item of this.history) {
      if (item.entry.at >= oldest && this.bytes <= budget) break
      this.bytes -= item.bytes
      removed++
    }
    if (!removed) return
    this.history.splice(0, removed)
    this.replace = true
  }

  private async restore(root: string): Promise<void> {
    if (!isAbsolute(root)) { this.unavailable = true; return }
    await mkdir(root, { recursive: true, mode: 0o700 })
    if (!(await lstat(root)).isDirectory()) { this.unavailable = true; return }
    const info = await lstat(this.file).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    if (!info) { this.replace = true; return }
    if (!info.isFile() || info.nlink !== 1) { this.unavailable = true; return }
    if (info.size > maxBytes) { this.incomplete = this.replace = true; return }
    await using handle = await open(this.file, 'r')
    const current = await handle.stat()
    if (current.dev !== info.dev || current.ino !== info.ino || current.nlink !== 1 || current.size !== info.size) {
      this.unavailable = true
      return
    }
    const data = Buffer.alloc(info.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
      if (bytesRead === 0) { this.unavailable = true; return }
      offset += bytesRead
    }
    const restored: Row[] = []
    // Bound the work per turn even if a damaged file contains millions of empty lines.
    let nextYield = 32 * 1024
    for (let start = 0; start < data.length;) {
      if (start >= nextYield) { await setImmediate(); nextYield = start + 32 * 1024 }
      const end = data.indexOf(10, start)
      if (end < 0) { this.incomplete = this.replace = true; break }
      const line = end - start <= 2048 ? data.toString('utf8', start, end) : ''
      start = end + 1
      const item = line && parseLine(line)
      if (!item) { this.incomplete = this.replace = true; continue }
      if (item.entry.at < Date.now() - retentionMs) { this.replace = true; continue }
      if (item.line !== line + '\n') this.replace = true
      restored.push(item)
    }
    this.committed = restored.length
    const latest = restored.findLast(item => item.entry.category === 'update')?.entry
    if (latest?.phase === 'restart' && latest.outcome === 'started') this.restart = latest
    this.history = restored.concat(this.history)
    this.bytes += restored.reduce((sum, item) => sum + item.bytes, 0)
    this.prune()
  }

  private schedule(): void {
    if (this.writing || this.unavailable) return
    this.writing = this.persist().catch(() => {
      // A partial append is repaired by the next launch. Never append to that line again in this process.
      this.unavailable = true
    }).finally(() => {
      this.writing = undefined
      if (this.replace || this.committed < this.history.length) this.schedule()
    })
  }

  private async persist(): Promise<void> {
    await this.loaded
    while (!this.unavailable && (this.replace || this.committed < this.history.length)) {
      const replace = this.replace
      this.replace = false
      const content = this.history.slice(replace ? 0 : this.committed).map(item => item.line).join('')
      this.committed = this.history.length
      if (replace) {
        await writeFileAtomic(this.file, content, { mode: 0o600, dirMode: 0o700 })
      } else {
        const info = await lstat(this.file)
        if (!info.isFile() || info.nlink !== 1) { this.unavailable = true; return }
        await using handle = await open(this.file, 'a')
        const current = await handle.stat()
        if (current.ino !== info.ino || current.dev !== info.dev || current.nlink !== 1
          || current.size + Buffer.byteLength(content) > maxBytes) {
          this.unavailable = true
          return
        }
        await handle.writeFile(content)
      }
    }
  }
}

function parseLine(line: string): Row | undefined {
  try {
    const parsed = entrySchema.safeParse(JSON.parse(line))
    if (parsed.success && parsed.data.at <= Date.now()) return row(parsed.data)
  } catch (_invalidLine) {
    return
  }
}
