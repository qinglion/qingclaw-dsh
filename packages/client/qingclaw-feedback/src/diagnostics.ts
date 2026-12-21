/** Closed-set failure facts for local preview and batched reporting. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-credentials/types'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import type {} from '@deepseek-ai/dsh-plugin-manager/types'
import { z } from 'zod'
import { diagnosticsSchema, type DiagnosticEvent, type Diagnostics } from './feedback-protocol.ts'

const limit = 30
const retentionMs = 7 * 24 * 60 * 60 * 1000
const networkCode = z.enum([
  'TRANSPORT', 'TIMEOUT', 'SERVER', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED',
])

function networkFailure(error: unknown) {
  try {
    if (typeof error === 'object' && error !== null && 'code' in error) return networkCode.safeParse(error.code).data
  } catch (_unreadableError) {
    // A foreign error getter must not interrupt the agent's error dispatch.
    return undefined
  }
}

/**
 * Track local plugin and network failures for the feedback preview.
 * @param ctx - Host lifetime owning a bounded, in-memory list of recent failures.
 * @param report - Web failures are also sent to the reporter when Desktop does not own them.
 * @returns Live web Host failures for clients without a native diagnostic journal.
 */
export function createDiagnostics(ctx: Context, report?: (event: DiagnosticEvent) => void): () => Diagnostics {
  const live: DiagnosticEvent[] = []
  function remember(event: DiagnosticEvent): void {
    report?.(event)
    live.push(event)
    if (live.length > limit) live.shift()
  }
  ctx.on('plugin-manager/operation', (operation) => {
    if (operation.phase !== 'settled' || operation.application !== 'failed') return
    remember({ at: Date.now(), category: 'plugin', phase: operation.stage, outcome: 'failed',
      operation_id: operation.id, error_code: operation.errorCode ?? 'operation-error' })
  })
  ctx.on('agent/error', ({ error }) => {
    const code = networkFailure(error)
    if (code) remember({ at: Date.now(), category: 'network', phase: 'network', outcome: 'failed', error_code: code })
  })
  onAccountReset(ctx, () => { live.length = 0 })

  return () => {
    const now = Date.now()
    const events = live.filter(event => event.at >= now - retentionMs && event.at <= now)
      .sort((a, b) => a.at - b.at).slice(-limit)
    return environment(events)
  }
}

/**
 * Attach the client version and platform to already filtered events.
 * @param events - Allowlisted failure facts from this Host.
 * @returns The operating environment without process details or device identifiers.
 */
export function environment(events: DiagnosticEvent[]): Diagnostics {
  const { version, platform, arch } = diagnosticsSchema.shape
  return {
    version: version.safeParse(process.env.DSH_CLIENT_VERSION).data ?? 'unknown',
    platform: platform.safeParse(process.platform).data ?? 'unknown',
    arch: arch.safeParse(process.arch).data ?? 'unknown',
    events,
  }
}

/**
 * Subscribe to the credential changes that revoke a pending share or report.
 * @param ctx - Account event source.
 * @param reset - Discard all account-bound data on credential replacement, expiration or logout.
 */
export function onAccountReset(ctx: Context, reset: () => void): void {
  ctx.on('credentials/record-updated', (key) => { if (key === 'deepseek-account-platform/default') reset() })
  ctx.on('deepseek-account/signed-out', reset)
  ctx.on('deepseek-account/session-expired', reset)
}
