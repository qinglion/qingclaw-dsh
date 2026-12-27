/** Short-lived QingClaw model JWT exchange, validation, caching, and invalidation. */
import { Buffer } from 'node:buffer'
import type { DeepSeekAccount, PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { beginCredentialRead, credentialPost, credentialResponseError, credentialSession, sessionKey } from './model-credential.ts'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { recoverRequest, waitForRequest } from './network-recovery.ts'
import { z } from 'zod'

const TOKEN_PATH = '/auth-api/v0/dsh/model_token'
const TOKEN_LIFETIME_SECONDS = 900
const TOKEN_REFRESH_MARGIN_MS = 60_000
const TOKEN_RESPONSE_LIMIT_BYTES = 65_536

const responseEnvelope = z.object({
  code: z.literal(0),
  data: z.object({
    biz_code: z.literal(0),
    biz_data: z.object({
      token: z.string().min(1).max(16_384),
      token_type: z.literal('Bearer'),
      expires_in: z.literal(TOKEN_LIFETIME_SECONDS),
      expires_at: z.number().int().positive(),
    }),
  }),
})
const jwtClaims = z.object({ exp: z.number().int().positive() })

interface ModelGrant {
  readonly token: string
  readonly usableUntil: number
}

interface CachedGrant extends ModelGrant {
  readonly identity: symbol
  readonly sessionKey: string
}

/** Dependencies of one cache instance, injectable for deterministic transport and clock tests. */
export interface ModelTokenCacheDependencies {
  /** Long-lived QingClaw device session owner. */
  readonly account: Pick<DeepSeekAccount, 'getPlatformSession'> & Partial<Pick<DeepSeekAccount, 'resolveRequestCredential'>>
  /**
   * Destination the account validates before releasing a credential; the public
   * rejection path only accepts the account service's own inference origin.
   */
  readonly rejectUrl?: () => string
  /** Deadline of one Platform token exchange. */
  readonly timeoutMs: () => number
  /** Wall clock used for JWT expiry; defaults to `Date.now`. */
  readonly now?: () => number
  /** HTTP implementation used for Platform exchange; defaults to global `fetch`. */
  readonly request?: typeof fetch
}

function invalidResponse(message: string, cause?: unknown): LlmError {
  return new LlmError(`QingClaw model-token response ${message}`, 'INVALID_RESPONSE', cause === undefined ? undefined : { cause })
}

function expirationOf(token: string): number {
  const parts = token.split('.')
  if (parts.length !== 3 || parts[1] === undefined || parts[1].length === 0) throw invalidResponse('contains an invalid JWT')
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch (error) {
    throw invalidResponse('contains an unreadable JWT payload', error)
  }
  const claims = jwtClaims.safeParse(decoded)
  if (!claims.success) throw invalidResponse('contains no valid JWT exp claim', claims.error)
  return claims.data.exp
}

async function readJson(response: Response): Promise<unknown> {
  if (response.body === null) throw invalidResponse('has no body')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      size += next.value.byteLength
      if (size > TOKEN_RESPONSE_LIMIT_BYTES) throw invalidResponse('exceeds the body limit')
      chunks.push(next.value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return value
  } catch (error) {
    throw invalidResponse('is not JSON', error)
  }
}

function endpointFailure(status: number): LlmError {
  if (status === 403) return new LlmError('QingClaw account has no active model entitlement.', 'HTTP_403', { status })
  if (status === 429) return new LlmError('QingClaw model-token exchange was rate limited.', 'RATE_LIMIT', { status })
  if (status >= 500) return new LlmError('QingClaw model-token service is unavailable.', 'SERVER', { status })
  return new LlmError(`QingClaw model-token endpoint answered HTTP ${status}.`, `HTTP_${status}`, { status })
}

/** In-memory short-token owner. It never persists a model JWT or exposes the device token to the gateway. */
export class ModelTokenCache {
  private readonly account: ModelTokenCacheDependencies['account']
  private readonly rejectUrl: (() => string) | undefined
  private readonly timeoutMs: () => number
  private readonly now: () => number
  private readonly request: typeof fetch
  private lifetime = new AbortController()
  private readonly pending = new Set<Promise<ModelGrant>>()
  private cached: CachedGrant | undefined
  private inflight: { readonly sessionKey: string; readonly promise: Promise<ModelGrant> } | undefined
  private generation = 0
  private closed = false

  /** @param dependencies - account service, deadline, clock, and HTTP transport. */
  constructor(dependencies: ModelTokenCacheDependencies) {
    this.account = dependencies.account
    this.rejectUrl = dependencies.rejectUrl
    this.timeoutMs = dependencies.timeoutMs
    this.now = dependencies.now ?? (() => Date.now())
    this.request = dependencies.request ?? fetch
  }

  /**
   * Resolve a usable model JWT for the current long-lived device session.
   * Concurrent misses for one session share one exchange; the cache stops using a token 60 seconds before `exp`.
   * @returns a short-lived JWT, or `undefined` while signed out.
   */
  async resolve(): Promise<string | undefined> {
    return (await this.resolveWithOrigin())?.token
  }

  /**
   * Resolve a JWT and the website that issued it from a single account session.
   * @param expectedSession - device login already selected for the tool request.
   * @returns the short-lived credential and website origin, or undefined while signed out.
   */
  async resolveWithOrigin(expectedSession?: string): Promise<{ origin: string; token: string; identity: symbol } | undefined> {
    if (this.closed) throw new LlmError('QingClaw model-token cache is disposed.', 'ABORTED')
    const lifetime = this.lifetime.signal
    const login = await beginCredentialRead(this.account, lifetime, this.timeoutMs())
    lifetime.throwIfAborted()
    if (login && expectedSession !== undefined && login.key !== expectedSession) {
      throw new LlmError('QingClaw account changed before the website token exchange.', 'ABORTED')
    }
    if (!login) {
      if (this.cached || this.inflight) this.clear()
      return undefined
    }
    const { session, key, until } = login
    const token = await this.tokenFor(session, key, lifetime, until)
    const owner = this.cached
    if (owner?.sessionKey !== key || owner.token !== token) {
      throw new LlmError('QingClaw account changed during credential exchange.', 'ABORTED')
    }
    return { origin: session.origin, token, identity: owner.identity }
  }

  /**
   * Bind model metadata to a device session without retaining its bearer token.
   * @param header - Authorization header used to fetch the model list.
   * @returns The cached identity if its token matches the header, otherwise undefined.
   */
  listingIdentity(header: string | undefined): symbol | undefined {
    if (this.cached && header === `Bearer ${this.cached.token}`) return this.cached.identity
  }

  /**
   * Only the same device session can reuse its last listing during an outage.
   * @param identity - Identity captured when the model list was fetched.
   * @returns Whether the current device session still owns that listing.
   */
  async ownsListing(identity: symbol): Promise<boolean> {
    const session = await credentialSession(this.account, this.lifetime.signal, Date.now() + this.timeoutMs())
    return session !== null && this.cached?.identity === identity && this.cached.sessionKey === sessionKey(session)
  }

  private async tokenFor(session: PlatformSession, key: string, lifetime: AbortSignal, until: number): Promise<string> {
    if (this.cached?.sessionKey === key && this.now() < this.cached.usableUntil) return this.cached.token
    if (this.inflight?.sessionKey === key) return (await this.inflight.promise).token

    const generation = this.generation
    const operation: Promise<ModelGrant> = recoverRequest('credential', Math.max(1, until - Date.now()), lifetime,
      async (signal, attempt) => {
        if (attempt > 0) {
          const current = await credentialSession(this.account, signal)
          if (!current || sessionKey(current) !== key || this.inflight?.promise !== operation) {
            throw new LlmError('QingClaw account changed before credential retry.', 'ABORTED')
          }
        }
        return this.exchange(session, signal)
      }).then(async (grant) => {
      if (!grant) {
        // A 401 is final. A slow login check must not turn it into another token request.
        const current = await credentialSession(this.account, lifetime, until)
        if (!current || sessionKey(current) !== key) {
          throw new LlmError('QingClaw account changed during credential exchange.', 'ABORTED')
        }
      }
      if (this.generation !== generation || this.inflight?.promise !== operation) {
        throw new LlmError('QingClaw model-token exchange was invalidated.', 'ABORTED')
      }
      if (!grant) {
        this.invalidateSession(key)
        await this.rejectDeviceGrant(session, lifetime, until)
        throw new LlmError('Sign in to QingClaw again to use the account provider.', 'ACCOUNT_SIGN_IN_REQUIRED', { status: 401 })
      }
      // A routine JWT refresh keeps the device identity. Signing out or switching devices does not.
      const identity = this.cached?.sessionKey === key ? this.cached.identity : Symbol()
      this.cached = { ...grant, sessionKey: key, identity }
      return grant
    }).finally(() => {
      this.pending.delete(operation)
      if (this.inflight?.promise === operation) this.inflight = undefined
    })
    this.inflight = { sessionKey: key, promise: operation }
    this.pending.add(operation)
    return (await operation).token
  }

  /**
   * Clear only the exact short JWT rejected by the gateway.
   * @param token - the token used by the rejected request.
   * @param identity - original login when the same JWT may have been issued again.
   */
  reject(token: string, identity?: symbol): void {
    if (this.cached?.token !== token || (identity !== undefined && this.cached.identity !== identity)) return
    // A replacement login may already be exchanging its own token while the old one is still cached.
    if (!this.inflight || this.inflight.sessionKey === this.cached.sessionKey) this.generation += 1
    this.cached = undefined
  }

  /** Clear all short-token state without changing the long-lived device session. */
  clear(): void {
    this.lifetime.abort(new LlmError('QingClaw account signed out.', 'ABORTED'))
    this.lifetime = new AbortController()
    this.cached = undefined
    this.inflight = undefined
    this.generation += 1
  }

  /** Abort exchanges and wait for admitted work before releasing this owner. */
  async dispose(): Promise<void> {
    this.closed = true
    this.generation += 1
    this.cached = undefined
    this.lifetime.abort(new LlmError('QingClaw model-token cache is disposed.', 'ABORTED'))
    await Promise.allSettled(this.pending)
  }

  private invalidateSession(key: string): void {
    if (this.cached?.sessionKey !== key && this.inflight?.sessionKey !== key) return
    if (this.cached?.sessionKey === key) this.cached = undefined
    if (this.inflight?.sessionKey === key) this.inflight = undefined
    this.generation += 1
  }

  private async rejectDeviceGrant(session: PlatformSession, lifetime: AbortSignal, until: number): Promise<void> {
    if (!this.account.resolveRequestCredential) return
    const destination = this.rejectUrl?.() ?? session.origin
    using limit = deadline(lifetime, Math.max(1, until - Date.now()), 'QINGCLAW_LOGIN_CHECK_TIMEOUT')
    const credential = await waitForRequest(this.account.resolveRequestCredential(destination), limit.signal).catch(() => undefined)
    const token = credential && (credential.credentialHeaders ?? credential.headers)['x-dsh-auth-token']
    if (limit.signal.aborted || Date.now() >= until || credential?.revoked.aborted || (credential && token !== session.token)) {
      throw new LlmError('QingClaw account changed before credential removal.', 'ABORTED')
    }
    // A matching rejection can emit signed-out and cancel our own lifetime. Keep the 401.
    if (credential) await waitForRequest(credential.reject(), limit.signal).catch(() => undefined)
  }

  private async exchange(session: PlatformSession, signal: AbortSignal): Promise<ModelGrant | undefined> {
    const init = credentialPost(session, signal)
    const url = new URL(TOKEN_PATH, session.origin).href
    let response: Response
    try {
      response = await this.request(url, init)
    } catch (error) {
      signal.throwIfAborted()
      throw new LlmError('Could not reach the QingClaw model-token service.', 'TRANSPORT', { cause: error })
    }
    signal.throwIfAborted()
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      if (response.status === 401) return undefined
      throw endpointFailure(response.status)
    }
    let body: unknown
    try {
      body = await readJson(response)
    } catch (error) {
      throw credentialResponseError('model-token', signal, error)
    }
    const parsed = responseEnvelope.safeParse(body)
    if (!parsed.success) throw invalidResponse('does not match the success protocol', parsed.error)
    const grant = parsed.data.data.biz_data
    const exp = expirationOf(grant.token)
    if (grant.expires_at !== exp) throw invalidResponse('disagrees with its JWT exp claim')
    const usableUntil = exp * 1_000 - TOKEN_REFRESH_MARGIN_MS
    if (usableUntil <= this.now()) throw invalidResponse('expires within the refresh margin')
    return { token: grant.token, usableUntil }
  }
}
