/** One paid tool request bound to a single route and account key generation. */
import { createHash } from 'node:crypto'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { identifyToolClient } from './tool-client.ts'
import { z } from 'zod'
import type { ModelKeyCache } from './model-key.ts'
import type { ModelTokenCache } from './model-token.ts'
import { waitForRequest } from './network-recovery.ts'

const errorPayload = z.object({ error: z.object({ code: z.string().optional(), message: z.string().optional() }) })

/** The account owns the cache shared with inference and media. */
export type ToolKeys = Pick<ModelKeyCache, 'resolveBound' | 'isCurrent' | 'reject' | 'reconcileQuota'>

/** Short-lived credentials for existing website tool routes. */
export type ToolTokens = Pick<ModelTokenCache, 'resolveWithOrigin' | 'reject'>

interface SearchGrant {
  origin: string
  identity: symbol | undefined
  fingerprint: string | undefined
}

// ModelKeyCache returns the same object until replacement. A website token can refresh independently.
const grants = new WeakMap<object, SearchGrant>()
function searchGrant(key: object, origin: string, relay?: { identity: symbol; token: string }): SearchGrant {
  const prior = grants.get(key)
  const fingerprint = relay && createHash('sha256').update(relay.token).digest('hex')
  if (prior?.origin === origin && prior.identity === relay?.identity && prior.fingerprint === fingerprint) return prior
  const grant = { origin, identity: relay?.identity, fingerprint }
  grants.set(key, grant)
  return grant
}

interface GatewayTool {
  readonly relayed: boolean
  readonly searchGrant?: object
  checkOwner(check: (binding: string) => void, use?: 'request' | 'login'): Promise<void>
  post(request: typeof fetch, body: string | FormData, headers: HeadersInit, signal?: AbortSignal, retry?: boolean): Promise<Response>
  failure(status: number, text: string, pdfOrder?: boolean): Promise<LlmError>
}

/**
 * Bind one call before the first upload. A retry keeps the same account and endpoint.
 * @param keys - the account's gateway credentials.
 * @param tokens - website credential cache for accounts without direct tool access.
 * @param baseURL - the configured inference URL, including any protocol suffix.
 * @param operation - the gateway's standalone tool.
 * @param signal - cancels this caller without interrupting a shared exchange.
 * @param expectedSession - login captured before reading an upload, or null when signed out.
 * @returns a bound request, or undefined while signed out.
 */
export async function gatewayTool(
  keys: ToolKeys, tokens: ToolTokens, baseURL: string, operation: 'ocr' | 'asr' | 'search' | 'fetch', signal?: AbortSignal,
  expectedSession?: string | null,
): Promise<GatewayTool | undefined> {
  signal?.throwIfAborted()
  const key = await waitForRequest(keys.resolveBound(), signal)
  if (!key) return undefined
  if (expectedSession !== undefined && key.sessionKey !== expectedSession) {
    throw new LlmError('QingClaw account changed before upload.', 'ABORTED')
  }
  // Old gateways reject desktop tool credentials. Decide before sending any paid payload.
  const relay = key.directTools ? undefined : await waitForRequest(tokens.resolveWithOrigin(key.sessionKey), signal)
  if (!key.directTools && (!relay || !await waitForRequest(keys.isCurrent(key), signal))) {
    throw new LlmError('QingClaw account changed before upload.', 'ABORTED')
  }
  const url = new URL('/auth-api/v0/dsh/tools/' + operation, relay?.origin ?? new URL(baseURL).origin)
  let bearer = relay?.token ?? key.key
  return {
    relayed: relay !== undefined,
    ...operation === 'search' && { searchGrant: searchGrant(key, url.origin, relay) },
    async checkOwner(check, use = 'request') {
      if (!await waitForRequest(keys.isCurrent(key, use, signal), signal)) {
        throw new LlmError('QingClaw account changed during web retrieval.', 'ABORTED')
      }
      check(key.sessionKey)
    },
    async post(request, body, headers, attemptSignal, retry = false) {
      if (retry) {
        const current = relay && await waitForRequest(tokens.resolveWithOrigin(key.sessionKey), attemptSignal)
        if ((relay && (current?.identity !== relay.identity || current.origin !== relay.origin))
          || !await waitForRequest(keys.isCurrent(key), attemptSignal)) {
          throw new LlmError('QingClaw account changed during upload.', 'ABORTED')
        }
        bearer = current?.token ?? key.key
      }
      attemptSignal?.throwIfAborted()
      const auth = new Headers(headers)
      identifyToolClient(auth)
      auth.set('authorization', 'Bearer ' + bearer)
      return request(url, {
        method: 'POST', body, headers: auth, redirect: 'error', credentials: 'omit', signal: attemptSignal ?? null,
      })
    },
    async failure(status, text, pdfOrder) {
      let detail
      try {
        detail = errorPayload.safeParse(JSON.parse(text)).data?.error
      } catch (_invalidErrorPayload) {
        // The gateway may have closed the response after sending the status.
      }
      if (status === 401) {
        if (relay) tokens.reject(bearer, relay.identity)
        else keys.reject(key)
        return new LlmError('青狮凭证已失效，请重试。', 'ACCOUNT_TOKEN_INVALID', { status })
      }
      if ((status === 402 || status === 429) && detail?.code === 'ACCOUNT_QUOTA_HELD') {
        return LlmError.fromFailure({ code: 'ACCOUNT_QUOTA_HELD', status, message: '额度暂被进行中的任务占用，请稍后重试。' })
      }
      if (status === 402) {
        await keys.reconcileQuota(key)
        return new LlmError(detail?.message && detail.message !== 'ACCOUNT_QUOTA' ? detail.message : '青狮账号额度不足。', 'ACCOUNT_QUOTA', { status })
      }
      if (status === 429) return new LlmError('工具服务繁忙，请稍后重试。', 'RATE_LIMIT', { status })
      if (pdfOrder && operation === 'ocr' && status === 502 && detail?.code === 'billing_pending') {
        return LlmError.fromFailure({ code: 'OCR_BILLING_PENDING', status, message: '该批次结算状态未明，请核对原订单。' })
      }
      if (status === 409) {
        const message = operation === 'search' || operation === 'fetch'
          ? '检索请求发生冲突。请逐项核对处理进度和扣费记录，不要自动重试。'
          : '该批次已提交，请先检查处理进度，避免重复扣费。'
        return new LlmError(message, 'HTTP_409', { status })
      }
      return new LlmError(detail?.message || 'QingClaw tool request failed: ' + String(status), 'UNKNOWN', { status })
    },
  }
}
