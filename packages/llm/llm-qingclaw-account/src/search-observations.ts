/** Per-login, in-memory observation of actual search dispatches. No query or session data leaves the window. */
import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import { z } from 'zod'
import { sessionKey } from './model-credential.ts'
import { waitForRequest } from './network-recovery.ts'
import { toolClientVersion } from './tool-client.ts'

const windowMs = 600_000
const capacity = 512
const origin = 'https://qingclaw.com'
const uuid = z.uuidv4()

type Result = 'ok' | 'rejected' | 'transport' | 'cancelled'
interface Sample {
  at: number
  digest: string
  scope: object | undefined
  subagent: boolean
  relayed: boolean
  readers: { shared: number } | undefined
  outcome: Result | 'pending'
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function summarize(rows: Sample[]) {
  const seen = new Map<string, Set<object>>()
  const counts = {
    dispatched: rows.length, repeated: 0, same_step: 0, shared: 0, unscoped: 0, subagent: 0, relayed: 0,
    ok: 0, rejected: 0, transport: 0, cancelled: 0, pending: 0,
  }
  for (const item of rows) {
    let steps = seen.get(item.digest)
    if (steps) {
      counts.repeated++
      if (item.scope && steps.has(item.scope)) counts.same_step++
    } else {
      steps = new Set<object>()
      seen.set(item.digest, steps)
    }
    if (item.scope) steps.add(item.scope)
    else counts.unscoped++
    if (item.subagent) counts.subagent++
    if (item.relayed) counts.relayed++
    counts.shared = Math.min(1_000_000, counts.shared + (item.readers?.shared ?? 0))
    counts[item.outcome]++
  }
  return counts
}

interface SearchStart {
  binding: string
  query: string
  requestId: string
  scope: Sample['scope']
  readers: Sample['readers']
  relayed: boolean
  subagent: boolean
}

/** One transport result per dispatched search. Shared readers never create another sample. */
export type ObserveSearch = (start: SearchStart) => ((result: Result) => void) | undefined

/**
 * Report high search frequency through the existing automatic feedback endpoint.
 * @param ctx - Account owner and plugin lifetime.
 * @returns A recorder that never schedules paid work or retries a search.
 */
export function installSearchObservations(ctx: Context): ObserveSearch {
  const enabled = () => process.env.QINGCLAW_AUTO_DIAGNOSTICS !== '0'
    && process.env.DSH_TELEMETRY_DISABLED !== '1' && !ctx.get('profileContext')?.telemetryDisabledEnv
  const rows: Sample[] = []
  let account: string | undefined
  let next = 0
  let lifetime = new AbortController()
  const jobs = new Set<Promise<void>>()

  function clear() {
    lifetime.abort()
    rows.length = 0
    account = undefined
    next = 0
  }
  function reset() {
    clear()
    lifetime = new AbortController()
  }
  ctx.on('deepseek-account/signed-out', reset)
  ctx.on('deepseek-account/session-expired', reset)
  ctx.effect(() => async () => {
    clear()
    await Promise.allSettled(jobs)
  }, 'llm-qingclaw-account: search observations')

  async function send(event: object, owner: string, signal: AbortSignal) {
    const current = await waitForRequest(ctx.deepseekAccount.getPlatformSession(), signal)
    if (signal.aborted || !enabled() || current?.origin !== origin || !current.token || digest(sessionKey(current)) !== owner) return
    const platform = ['darwin', 'linux', 'win32'].includes(process.platform) ? process.platform : 'unknown'
    const arch = ['arm', 'arm64', 'ia32', 'x64', 'riscv64'].includes(process.arch) ? process.arch : 'unknown'
    const response = await fetch(origin + '/auth-api/v0/dsh/feedback', {
      method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', signal,
      headers: { 'X-DSH-Auth-Token': current.token, 'content-type': 'application/json' },
      body: JSON.stringify({
        submission_id: randomUUID(), category: 'diagnostic',
        diagnostics: { version: toolClientVersion(), platform, arch, events: [event] },
      }),
    })
    await response.body?.cancel()
  }

  return ({ binding, query, requestId, scope, readers, subagent, relayed }) => {
    if (lifetime.signal.aborted || !enabled() || !uuid.safeParse(requestId).success) return
    const owner = digest(binding)
    const at = Date.now()
    const last = rows.at(-1)
    if (owner !== account || (last && last.at > at)) reset()
    account = owner
    while (rows.length >= capacity || (rows[0] && at - rows[0].at >= windowMs)) rows.shift()
    const sample: Sample = { at, digest: digest(query), scope, readers, subagent, relayed, outcome: 'pending' }
    rows.push(sample)
    return (outcome) => {
      if (sample.outcome !== 'pending') return
      sample.outcome = outcome
      const now = Date.now()
      if (now < next || now < at || now - at >= windowMs || !rows.includes(sample) || !enabled()) return
      const active = rows.filter(row => now - row.at < windowMs && now >= row.at)
      const first = active[0]
      if (!first) return
      const counts = summarize(active)
      if (counts.dispatched < 40 && counts.repeated < 5) return
      next = now + windowMs
      const event = {
        at: now, category: 'search', phase: 'frequency', outcome: 'observed', operation_id: requestId,
        duration_ms: now - first.at, reason: counts.dispatched >= 40 ? 'volume' : 'repeat', ...counts,
      }
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)])
      const job = send(event, owner, signal).catch(() => undefined).finally(() => jobs.delete(job))
      jobs.add(job)
    }
  }
}
