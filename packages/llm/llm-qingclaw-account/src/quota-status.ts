/** The owner can check a paused account without starting a model or tool request. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import { waitForRequest } from './network-recovery.ts'
import type { ModelKeyCache } from './model-key.ts'

const headers = { 'cache-control': 'no-store' }
const status = z.object({ status: z.enum(['ready', 'waiting', 'empty']) })

function unavailable(code: number) {
  return new Response(null, { status: code, headers })
}

async function snapshot(response: Response) {
  if (!response.ok || !response.body || response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
    await response.body?.cancel()
    return
  }
  const parts: Uint8Array[] = []
  let bytes = 0
  for await (const part of response.body) {
    bytes += part.byteLength
    if (bytes > 1024) return
    parts.push(part)
  }
  return status.safeParse(JSON.parse(Buffer.concat(parts).toString('utf8'))).data
}

/**
 * Register a read-only credit probe for the active account.
 * @param ctx - account adapter lifetime and optional owner-only Host transport.
 * @param keys - current login's API key cache, shared with chat.
 * @param settings - capture the provider origin and credential timeout for this one read.
 */
export function installQuotaCheck(
  ctx: Context, keys: ModelKeyCache, settings: () => { protocol: { baseURL: string }; modelTokenTimeoutMs: number },
): void {
  ctx.inject(['connection'], (child) => {
    let lifetime = new AbortController()
    child.on('deepseek-account/signed-out', () => {
      lifetime.abort()
      lifetime = new AbortController()
    })
    child.effect(() => {
      const unregister = child.connection.fetch.register({
        path: '/api/qingclaw/quota-status', methods: ['GET'], requestBody: 'buffered',
        async fetch(request) {
          if (new URL(request.url).search) return unavailable(400)
          const options = settings()
          const signal = AbortSignal.any([request.signal, lifetime.signal, AbortSignal.timeout(Math.ceil(options.modelTokenTimeoutMs))])
          try {
            signal.throwIfAborted()
            const key = await waitForRequest(keys.resolveBound(), signal)
            if (!key) return unavailable(401)
            const response = await fetch(new URL('/v1/quota/status', options.protocol.baseURL), {
              method: 'GET', cache: 'no-store', redirect: 'error', credentials: 'omit', signal,
              headers: { authorization: 'Bearer ' + key.key, accept: 'application/json' },
            })
            const result = await snapshot(response)
            if (!await waitForRequest(keys.isCurrent(key), signal)) return unavailable(401)
            if (response.status === 401) keys.reject(key)
            if (!result) return unavailable(502)
            return Response.json(result, { headers })
          } catch (error) {
            if (signal.aborted) return unavailable(504)
            // A login with exhausted credit may be denied a fresh gateway credential.
            if (error instanceof LlmError && error.code === 'ACCOUNT_QUOTA') return Response.json({ status: 'empty' }, { headers })
            if (error instanceof LlmError && error.code === 'ACCOUNT_QUOTA_HELD') return Response.json({ status: 'waiting' }, { headers })
            if (error instanceof LlmError && error.code === 'ABORTED') return unavailable(401)
            return unavailable(502)
          }
        },
      })
      return () => { lifetime.abort(); return unregister() }
    }, 'qingclaw: check account status')
  })
}
