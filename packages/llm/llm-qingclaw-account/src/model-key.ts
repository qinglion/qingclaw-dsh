/** Per-user QingClaw gateway API-key exchange and caching. */
import { Buffer } from 'node:buffer'
import type { DeepSeekAccount, PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { beginCredentialRead, credentialPost, credentialResponseError, credentialSession, sessionKey } from './model-credential.ts'
import { recoverRequest } from './network-recovery.ts'
import { identifyToolClient } from './tool-client.ts'
import { z } from 'zod'

const KEY_PATH = '/auth-api/v0/dsh/model_key'
const RESPONSE_LIMIT_BYTES = 16_384

const responseEnvelope = z.object({
  code: z.literal(0),
  data: z.object({
    biz_code: z.literal(0),
    biz_data: z.object({ api_key: z.string().min(1).max(4096), direct_tools: z.unknown().optional() }),
  }),
})

const deniedResponse = z.object({
  data: z.object({
    reason: z.string().optional(), message: z.string().optional(), remaining_tokens: z.number().optional(),
    quota_available: z.number().nullish().catch(undefined),
    quota_held: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish().catch(undefined),
  }),
})

interface CachedKey {
  readonly sessionKey: string
  readonly key: string
  readonly directTools: boolean
}

/** Dependencies of one API-key cache, injectable for tests. */
export interface ModelKeyCacheDependencies {
  readonly account: Pick<DeepSeekAccount, 'getPlatformSession' | 'refreshUsage'>
  readonly timeoutMs: () => number
  readonly request?: typeof fetch
}

export { sessionKey } from './model-credential.ts'

function invalidResponse(message: string, cause?: unknown): LlmError {
  return new LlmError(`QingClaw model-key response ${message}`, 'INVALID_RESPONSE', cause === undefined ? undefined : { cause })
}

function endpointFailure(status: number, detail?: string): LlmError {
  if (status === 401) return new LlmError('QingClaw model-key credential was rejected.', 'ACCOUNT_TOKEN_INVALID', { status })
  if (status === 403) return new LlmError(detail ?? 'QingClaw account has no active model entitlement.', 'HTTP_403', { status })
  if (status === 429) return new LlmError('QingClaw model-key exchange was rate limited.', 'RATE_LIMIT', { status })
  if (status >= 500) return new LlmError('QingClaw model-key service is unavailable.', 'SERVER', { status })
  return new LlmError(`QingClaw model-key endpoint answered HTTP ${status}.`, `HTTP_${status}`, { status })
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text()
  if (Buffer.byteLength(text) > RESPONSE_LIMIT_BYTES) throw invalidResponse('exceeds the body limit')
  try {
    return JSON.parse(text)
  } catch (error) {
    throw invalidResponse('is not JSON', error)
  }
}

/** In-memory owner of the long-lived per-user gateway API key. */
export class ModelKeyCache {
  private readonly account: ModelKeyCacheDependencies['account']
  private readonly timeoutMs: () => number
  private readonly request: typeof fetch
  private lifetime = new AbortController()
  private readonly pending = new Set<Promise<CachedKey>>()
  private cached: CachedKey | undefined
  private inflight: { readonly sessionKey: string; readonly promise: Promise<CachedKey> } | undefined
  private issued = new WeakSet<CachedKey>()
  private reconciliations = new WeakMap<CachedKey, Promise<void>>()
  private closed = false

  /** @param dependencies - account service, deadline, and HTTP transport. */
  constructor(dependencies: ModelKeyCacheDependencies) {
    this.account = dependencies.account
    this.timeoutMs = dependencies.timeoutMs
    this.request = dependencies.request ?? fetch
  }

  /**
   * Resolve the gateway API key for the current device session.
   * @returns the API key, or `undefined` while signed out.
   */
  async resolve(): Promise<string | undefined> {
    return (await this.resolveBound())?.key
  }

  /**
   * Capture one credential generation so late errors cannot invalidate a new session or exchange.
   * @param expectedSession - Optional caller grant that must still own the exchange.
   * @returns the session-bound gateway key, or undefined while signed out.
   */
  async resolveBound(expectedSession?: string): Promise<CachedKey | undefined> {
    if (this.closed) throw new LlmError('QingClaw model-key cache is disposed.', 'ABORTED')
    const lifetime = this.lifetime.signal
    const login = await beginCredentialRead(this.account, lifetime, this.timeoutMs())
    lifetime.throwIfAborted()
    if (expectedSession !== undefined && login?.key !== expectedSession) {
      throw new LlmError('QingClaw account changed before the model-key exchange.', 'ABORTED')
    }
    if (!login) {
      if (this.cached || this.inflight) this.clear()
      return undefined
    }
    const { session, key, until } = login
    if (this.cached?.sessionKey === key) return this.cached
    if (this.inflight?.sessionKey === key) return await this.inflight.promise

    const operation: Promise<CachedKey> = recoverRequest('credential', Math.max(1, until - Date.now()), lifetime,
      async (signal, attempt) => {
        if (attempt > 0) {
          const current = await credentialSession(this.account, signal)
          if (!current || sessionKey(current) !== key || this.inflight?.promise !== operation) {
            throw new LlmError('QingClaw account changed before gateway key retry.', 'ABORTED')
          }
        }
        return this.exchange(session, signal)
      }).then(async (grant): Promise<CachedKey> => {
      const current = await credentialSession(this.account, lifetime, until)
      if (this.closed || !current || sessionKey(current) !== key || this.inflight?.promise !== operation) {
        throw new LlmError('QingClaw account changed during the model-key exchange.', 'ABORTED')
      }
      this.cached = { sessionKey: key, ...grant }
      this.issued.add(this.cached)
      return this.cached
    }).finally(() => {
      this.pending.delete(operation)
      if (this.inflight?.promise === operation) this.inflight = undefined
    })
    this.inflight = { sessionKey: key, promise: operation }
    this.pending.add(operation)
    return await operation
  }

  /**
   * Check ownership without exchanging credentials for a different user.
   * @param key - the original request's key generation.
   * @param use - requests require the current key by default. A receipt already returned by
   * the gateway can also use a key retired by a concurrent quota refusal. A chat or web reply
   * only needs the issuing login, even if a different request renewed the key.
   * @param signal - Cancel a credential check when the caller stops waiting.
   * @returns whether the original login can still perform this operation.
   */
  async isCurrent(key: CachedKey, use: 'request' | 'receipt' | 'login' = 'request', signal?: AbortSignal): Promise<boolean> {
    const active = signal ? AbortSignal.any([this.lifetime.signal, signal]) : this.lifetime.signal
    const session = await credentialSession(this.account, active, Date.now() + this.timeoutMs())
    if (this.closed || !session || sessionKey(session) !== key.sessionKey) return false
    if (use === 'login') return this.issued.has(key)
    return this.cached === key || (use === 'receipt' && this.reconciliations.has(key))
  }

  /**
   * Drop the exact key rejected by the gateway.
   * @param key - the rejected credential generation.
   */
  reject(key: CachedKey): void {
    if (this.cached !== key) return
    this.cached = undefined
  }

  /**
   * Retire a depleted gateway key and notify the signed-in account once per key generation.
   * @param rejected - the key used by the request that exhausted its quota.
   */
  reconcileQuota(rejected: CachedKey): Promise<void> {
    const existing = this.reconciliations.get(rejected)
    if (existing) return existing
    if (this.closed || this.cached !== rejected) return Promise.resolve()
    this.reject(rejected)
    const refresh = this.refreshUsage(rejected.sessionKey)
    this.reconciliations.set(rejected, refresh)
    return refresh
  }

  private refreshUsage(expectedSession: string): Promise<void> {
    return credentialSession(this.account, this.lifetime.signal, Date.now() + this.timeoutMs()).then(async (session) => {
      if (!this.closed && session && sessionKey(session) === expectedSession) {
        // The profile refresh queries the gateway balance. The next model request obtains its own new key.
        await this.account.refreshUsage(session.token)
      }
    }).catch(() => {
      // Account refresh failures must not mask the original gateway failure.
    })
  }

  /** Clear all cached keys without changing the device session. */
  clear(): void {
    this.issued = new WeakSet()
    this.reconciliations = new WeakMap()
    this.lifetime.abort(new LlmError('QingClaw account signed out.', 'ABORTED'))
    this.lifetime = new AbortController()
    this.cached = undefined
    this.inflight = undefined
  }

  /** Abort exchanges and wait for admitted work before releasing this owner. */
  async dispose(): Promise<void> {
    this.closed = true
    this.cached = undefined
    this.lifetime.abort(new LlmError('QingClaw model-key cache is disposed.', 'ABORTED'))
    await Promise.allSettled(this.pending)
  }

  private async exchange(session: PlatformSession, signal: AbortSignal): Promise<Pick<CachedKey, 'key' | 'directTools'>> {
    const init = credentialPost(session, signal)
    const headers = new Headers(init.headers)
    identifyToolClient(headers)
    init.headers = headers
    const url = new URL(KEY_PATH, session.origin).href
    let response: Response
    try {
      response = await this.request(url, init)
    } catch (error) {
      signal.throwIfAborted()
      throw new LlmError('QingClaw model-key exchange failed.', 'TRANSPORT', { cause: error })
    }
    signal.throwIfAborted()
    if (!response.ok) {
      if (response.status === 403 || response.status === 429) {
        const denial = deniedResponse.safeParse(await readJson(response).catch(() => undefined)).data?.data
        const available = denial?.quota_available ?? denial?.remaining_tokens
        const quotaDenied = denial?.reason === 'no_quota' || denial?.reason === 'free_quota_exhausted'
          || (denial?.reason === 'subscription_expired' && denial.remaining_tokens === 0)
        const legacyHold = response.status === 403 && quotaDenied && available !== undefined
          && available + (denial.quota_held ?? 0) > 0
        const waiting = legacyHold || (response.status === 429 && denial?.reason === 'quota_held')
        if (waiting || (response.status === 403 && quotaDenied)) {
          if (!waiting) await this.refreshUsage(sessionKey(session))
          const active = await credentialSession(this.account, signal)
          signal.throwIfAborted()
          if (!active || sessionKey(active) !== sessionKey(session)) {
            throw new LlmError('QingClaw account changed during the model-key exchange.', 'ABORTED')
          }
        }
        if (waiting) {
          throw LlmError.fromFailure({ code: 'ACCOUNT_QUOTA_HELD', status: response.status, message: '额度暂被进行中的任务占用，请稍后重试。' })
        }
        if (response.status === 429) throw endpointFailure(response.status)
        // The website only labels an expired subscription a quota refusal when its remaining balance is zero.
        if (quotaDenied) {
          throw new LlmError(denial.message ?? '网关返回额度不足，请刷新用量。', 'ACCOUNT_QUOTA', { status: 403 })
        }
        throw endpointFailure(403, denial?.message)
      }
      await response.body?.cancel().catch(() => undefined)
      throw endpointFailure(response.status)
    }
    let body: unknown
    try {
      body = await readJson(response)
    } catch (error) {
      throw credentialResponseError('model-key', signal, error)
    }
    const parsed = responseEnvelope.safeParse(body)
    if (!parsed.success) throw invalidResponse('has an unexpected envelope', parsed.error)
    const grant = parsed.data.data.biz_data
    return { key: grant.api_key, directTools: grant.direct_tools === true }
  }
}
