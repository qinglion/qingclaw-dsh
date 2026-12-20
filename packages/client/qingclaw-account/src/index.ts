import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import { z } from 'zod'
import { createUsageHistoryCache, loadUsageHistory } from './usage-history.ts'
import { recoverUsage } from './usage-recovery.ts'
import { withUsageLabels } from './usage-labels.ts'
import { parseUsageFilters, parseUsageReceipt, USAGE_PATH } from './usage-protocol.ts'

export const inject = ['connection', 'deepseekAccount']

const endpoint = '/auth-api/v0/dsh/model/usage_summary'
const envelope = z.object({
  code: z.literal(0),
  data: z.object({ biz_code: z.literal(0), biz_data: z.unknown() }),
})
const noStore = { 'cache-control': 'no-store' }

function unavailable(status: number): Response {
  return new Response(null, { status, headers: noStore })
}

// The three lists each contain at most 20 entries. Bound the decoded stream,
// including chunked or compressed responses with no useful Content-Length.
async function readPayload(response: Response): Promise<unknown> {
  if (!response.body || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    await response.body?.cancel()
    return
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > 1024 * 1024) return
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Expose a read-only account view on Connection's owner-only exact route.
 * @param ctx - plugin lifetime and Host account services.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => {
    const lifetime = new AbortController()
    const historyCache = createUsageHistoryCache()
    const unregister = ctx.connection.fetch.register({
      path: USAGE_PATH, methods: ['GET'], requestBody: 'buffered',
      async fetch(request) {
        const params = new URL(request.url).searchParams
        const history = params.get('history') === '1'
        if (history) {
          if (params.size !== 2 || !params.has('period')) return unavailable(400)
          params.delete('history')
        }
        const filters = parseUsageFilters(params)
        if (!filters) return unavailable(400)
        const signal = AbortSignal.any([request.signal, lifetime.signal, AbortSignal.timeout(history ? 90_000 : 15_000)])
        try {
          signal.throwIfAborted()
          const session = await ctx.deepseekAccount.getPlatformSession()
          if (!session?.token) return unavailable(401)
          const url = new URL(endpoint, session.origin)
          url.search = params.toString()
          const headers = new Headers(session.requestHeaders)
          headers.set('X-DSH-Auth-Token', session.token)
          const read = async () => {
            const response = await globalThis.fetch(url, {
              method: 'GET', headers, cache: 'no-store', redirect: 'error', signal,
            })
            if (!response.ok) {
              await response.body?.cancel()
              return unavailable(response.status >= 400 ? response.status : 502)
            }
            const result = envelope.safeParse(await readPayload(response))
            if (!result.success) return unavailable(502)
            return result.data.data.biz_data
          }
          const stillCurrent = async () => {
            const current = await ctx.deepseekAccount.getPlatformSession()
            signal.throwIfAborted()
            return current && current.token === session.token && current.origin === session.origin
              && (session.userId === null || session.userId === current.userId)
          }
          let snapshot
          if (history) {
            const store = ctx.get('sessionPersistence')
            if (!store) return unavailable(409)
            headers.set('X-QC-Usage-History', '1')
            const result = await recoverUsage(filters.period, async (page) => {
              if (page > 1 && !await stillCurrent()) return
              url.searchParams.set('page', String(page))
              return read()
            }, async () => {
              if (!await stillCurrent()) throw new DOMException('Account changed', 'AbortError')
              return loadUsageHistory(store, signal, historyCache)
            }, signal)
            if (typeof result === 'number') return unavailable(result)
            snapshot = await withUsageLabels({ ...result, sessions: [] })
          } else {
            const payload = await read()
            if (payload instanceof Response) return payload
            const data = parseUsageReceipt(payload, filters)
            if (!data) return unavailable(502)
            snapshot = await withUsageLabels(data)
          }

          // A grant can change while the gateway is processing a long account history.
          if (!await stillCurrent()) return unavailable(401)
          return Response.json(snapshot, { headers: noStore })
        } catch {
          request.signal.throwIfAborted()
          return unavailable(signal.aborted ? 504 : 502)
        }
      },
    })
    return () => {
      lifetime.abort()
      return unregister()
    }
  }, 'qingclaw-account: usage summary')
}
