/** Versioned PDF recognition settings for the desktop profile. @module */
import { randomUUID } from 'node:crypto'
import { lstat, open, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import { z } from 'zod'
import { waitForRequest } from './network-recovery.ts'

const ORIGIN = 'https://qingclaw.com'
const ENDPOINT = ORIGIN + '/auth-api/v0/dsh/ocr_policy'
const BUILTIN = { revision: 1, maxRenderEdge: 3200, cloudTimeoutMs: 90_000 }
const MAX_BYTES = 4096
const HOUR = 3_600_000
const base = { schema: z.literal(1), revision: z.number().int().min(1).max(2_147_483_647) }

// Match literal digit masks, never compile a pattern received over the network.
// A final triple could be ordinary thousands grouping, including Indian grouping.
function reviewMask(mask: string): boolean {
  if (mask.length > 32) return false
  if (/^#+(?:[.,]#+)+%#+$/u.test(mask)) return true
  if (!/^#+(?:(?:\.#+){2,}|(?:,#+){2,})%?$/u.test(mask)) return false
  return mask.replace(/%$/u, '').split(/[.,]/u).at(-1)?.length !== 3
}

const policy = z.discriminatedUnion('enabled', [
  z.strictObject({ ...base, enabled: z.literal(false) }),
  z.strictObject({
    ...base, enabled: z.literal(true),
    max_render_edge: z.number().int().min(1600).max(4000),
    cloud_timeout_ms: z.number().int().min(30_000).max(180_000),
    amount_patterns: z.array(z.string().refine(reviewMask)).min(1).max(12)
      .refine(masks => new Set(masks).size === masks.length).optional(),
  }),
])
const cache = z.strictObject({ checkedAt: z.number().int().positive(), policy })
type Cached = z.infer<typeof cache>

/** One immutable decision per document operation. */
export interface OcrPolicy {
  readonly revision: number
  readonly maxRenderEdge: number
  readonly cloudTimeoutMs: number
  /** Literal templates may flag amounts for review. They never authorize an upload. */
  readonly amountPatterns?: readonly string[]
}

/**
 * Choose one operation's settings without rewriting the cached revision during an upgrade.
 * @param builtin - Settings shipped in this installation.
 * @param saved - Validated profile entry, or undefined for a new or damaged cache.
 * @param timeoutMs - Locally configured timeout, defaulting to the packaged value.
 * @returns A fresh snapshot with operator overrides taking priority over published changes.
 */
export function selectOcrPolicy(builtin: OcrPolicy, saved: Cached | undefined, timeoutMs: number): OcrPolicy {
  // checkedAt schedules a refresh only. A valid installed revision never expires.
  if (!saved || !saved.policy.enabled || saved.policy.revision <= builtin.revision) {
    return { ...builtin, cloudTimeoutMs: timeoutMs }
  }
  const current = saved.policy
  return {
    revision: current.revision,
    maxRenderEdge: current.max_render_edge,
    cloudTimeoutMs: timeoutMs === builtin.cloudTimeoutMs ? current.cloud_timeout_ms : timeoutMs,
    ...(current.amount_patterns && { amountPatterns: [...current.amount_patterns] }),
  }
}

async function readCache(path: string): Promise<Cached | undefined> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.size > MAX_BYTES) return
    const file = await open(path, 'r')
    try {
      const bytes = Buffer.alloc(MAX_BYTES + 1)
      const { bytesRead } = await file.read(bytes)
      if (bytesRead !== info.size) return
      const result = cache.safeParse(JSON.parse(bytes.toString('utf8', 0, bytesRead)))
      if (result.success) return result.data
    } finally {
      await file.close()
    }
  } catch (_unavailable) {
    // Missing, unreadable and corrupt profile caches all start from the packaged settings.
    return undefined
  }
}

async function saveCache(path: string, value: Cached): Promise<void> {
  const temporary = path + '.' + randomUUID()
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

async function download(signal: AbortSignal) {
  const response = await fetch(ENDPOINT, {
    signal, redirect: 'error', credentials: 'omit', cache: 'no-store', headers: { accept: 'application/json' },
  })
  if (response.status !== 200 || response.redirected || (response.url && response.url !== ENDPOINT)
      || response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json'
      || Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel()
    return
  }
  if (!response.body) return
  const buffer = Buffer.alloc(MAX_BYTES)
  let size = 0
  for await (const chunk of response.body) {
    if (size + chunk.length > buffer.length) return
    buffer.set(chunk, size)
    size += chunk.length
  }
  const result = policy.safeParse(JSON.parse(buffer.toString('utf8', 0, size)))
  return result.success ? result.data : undefined
}

/**
 * Local-only calls never resolve credentials or schedule a network operation.
 * @param ctx - Plugin instance owning the optional desktop profile and background refresh.
 * @param timeoutMs - A non-default operator timeout takes priority over remote tuning.
 * @returns Resolve the current snapshot, scheduling eligible updates for later documents.
 */
export function installOcrPolicy(ctx: Context, timeoutMs: number): (source: string) => Promise<OcrPolicy> {
  const profile: { dir: string } | undefined = ctx.get('profileContext')
  const path = profile && isAbsolute(profile.dir) ? join(profile.dir, 'qingclaw-ocr-policy-v1.json') : undefined
  const lifetime = new AbortController()
  let saved: Cached | undefined
  let loading: Promise<void> | undefined
  let pending: Promise<void> | undefined
  let nextCheck = 0
  let lastClock = 0
  ctx.effect(() => async () => {
    lifetime.abort()
    await Promise.allSettled([loading, pending])
  }, 'llm-qingclaw-account: OCR policy')

  async function refresh(file: string) {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])
    const session = await waitForRequest(ctx.deepseekAccount.getPlatformSession(), signal)
    if (session?.origin !== ORIGIN || signal.aborted) return
    const update = await waitForRequest(download(signal), signal)
    signal.throwIfAborted()
    if (!update || update.revision < BUILTIN.revision) return
    // Recheck the profile in case another Host refreshed it while this request was pending.
    const disk = await readCache(file)
    signal.throwIfAborted()
    if (disk && (!saved || disk.policy.revision > saved.policy.revision)) saved = disk
    if (saved && (update.revision < saved.policy.revision
      || (update.revision === saved.policy.revision && JSON.stringify(update) !== JSON.stringify(saved.policy)))) return
    const checkedAt = Date.now()
    if (update.revision > BUILTIN.revision) {
      // Only advertise a revision that will still be there on the next launch.
      const entry = { checkedAt, policy: update }
      await saveCache(file, entry)
      saved = entry
    }
    nextCheck = checkedAt + 6 * HOUR
  }

  return async (source) => {
    if (path) {
      loading ??= readCache(path).then((value) => {
        saved = value
        if (value && value.checkedAt <= Date.now()) nextCheck = value.checkedAt + 6 * HOUR
      })
      await loading
      const now = Date.now()
      if (now < lastClock) nextCheck = 0
      lastClock = now
      if ((source === 'auto' || source === 'cloud') && !lifetime.signal.aborted && !pending && now >= nextCheck) {
        nextCheck = now + 5 * 60_000
        pending = refresh(path).catch(() => undefined).finally(() => { pending = undefined })
      }
    }
    return selectOcrPolicy(BUILTIN, saved, timeoutMs)
  }
}
