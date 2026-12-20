/** One paid tool request bound to the inference origin and account key generation. */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { ModelKeyCache } from './model-key.ts'
import { waitForRequest } from './network-recovery.ts'

const errorPayload = z.object({ error: z.object({ code: z.string().optional(), message: z.string().optional() }) })

/** The account owns the cache shared with inference and media. */
export type ToolKeys = Pick<ModelKeyCache, 'resolveBound' | 'isCurrent' | 'reject' | 'reconcileQuota'>

interface GatewayTool {
  post(request: typeof fetch, body: string | FormData, headers: HeadersInit, signal?: AbortSignal, retry?: boolean): Promise<Response>
  failure(status: number, text: string): Promise<LlmError>
}

/**
 * Bind one call before the first upload. A retry keeps the same account and endpoint.
 * @param keys - the account's gateway credentials.
 * @param baseURL - the configured inference URL, including any protocol suffix.
 * @param operation - the gateway's standalone tool.
 * @param signal - cancels this caller without interrupting a shared exchange.
 * @returns a bound request, or undefined while signed out.
 */
export async function gatewayTool(
  keys: ToolKeys, baseURL: string, operation: 'ocr' | 'asr' | 'search' | 'fetch', signal?: AbortSignal,
): Promise<GatewayTool | undefined> {
  signal?.throwIfAborted()
  const url = new URL('/auth-api/v0/dsh/tools/' + operation, new URL(baseURL).origin)
  const key = await waitForRequest(keys.resolveBound(), signal)
  if (!key) return undefined
  return {
    async post(request, body, headers, attemptSignal, retry = false) {
      if (retry && !await waitForRequest(keys.isCurrent(key), attemptSignal)) {
        throw new LlmError('QingClaw account changed during upload.', 'ABORTED')
      }
      attemptSignal?.throwIfAborted()
      const auth = new Headers(headers)
      auth.set('authorization', 'Bearer ' + key.key)
      return request(url, {
        method: 'POST', body, headers: auth, redirect: 'error', credentials: 'omit', signal: attemptSignal ?? null,
      })
    },
    async failure(status, text) {
      let detail
      try {
        detail = errorPayload.safeParse(JSON.parse(text)).data?.error
      } catch {
        // The gateway may have closed the response after sending the status.
      }
      if (status === 401) {
        keys.reject(key)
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
      if (status === 409) return new LlmError('该批次已提交，请先检查处理进度，避免重复扣费。', 'HTTP_409', { status })
      return new LlmError(detail?.message || 'QingClaw tool request failed: ' + String(status), 'UNKNOWN', { status })
    },
  }
}
