import { HarnessError } from '@deepseek-ai/dsh-error'
import { useEffect, useState } from 'react'
import { marketRequest } from '../market-request.ts'
import type { PluginPublication, QingClawUser, RegistryPackage } from '../types.ts'

type Lists = { packages: RegistryPackage[]; publications: PluginPublication[]; users: QingClawUser[] }
/**
 * Load a management list and discard responses from previous searches.
 * @param action - Which management list to request.
 * @param query - Search text or null to suspend the request.
 * @param revision - Increment to refresh after a mutation or a retry.
 * @returns Rows and request state for the current search.
 */
export function useList<K extends keyof Lists>(action: K, query: string | null, revision: number): {
  rows: Lists[K]
  error: string
  loading: boolean
} {
  const [rows, setRows] = useState<Lists[K]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    if (query === null) return
    const controller = new AbortController()
    setError(''); setLoading(true)
    marketRequest<Partial<Lists>>(action, controller.signal, { params: query ? { q: query } : {} })
      .then((payload) => {
        const entries = payload[action]
        if (!entries || !Array.isArray(entries)) throw new HarnessError('Invalid response', 'QINGCLAW_MARKET_INVALID_RESPONSE')
        if (!controller.signal.aborted) setRows(entries)
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setRows([]); setError(err instanceof Error ? err.message : String(err))
        }
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => { controller.abort() }
  }, [action, query, revision])
  return { rows, error, loading }
}
