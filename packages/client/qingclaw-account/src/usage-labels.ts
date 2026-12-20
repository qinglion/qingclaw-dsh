import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { taskLabel } from './usage.ts'

const maxBytes = 128 * 1024
const labelFile = z.object({ version: z.literal(1), labels: z.record(z.string(), z.unknown()) })

async function readLabels(home: string) {
  const path = join(home, 'qingclaw-usage-labels.json')
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || !stat.size || stat.size > maxBytes) return
    // Bound the read even if another process replaces or extends the file.
    const buffer = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await file.read(buffer)
    if (bytesRead !== stat.size) return
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead))
    return labelFile.safeParse(JSON.parse(text)).data?.labels
  } finally {
    await file.close()
  }
}

/**
 * Decorate only IDs present in an authenticated receipt, never an arbitrary query ID.
 * @param data - sanitized account snapshot.
 * @returns The same receipt with optional display metadata for this page only.
 */
export async function withUsageLabels<T extends {
  sessions: ReadonlyArray<{ session_id: string }>
  orders: ReadonlyArray<{ session_id: string }>
}>(data: T): Promise<T & { local_tasks?: [string, string][] }> {
  const home = process.env.DSH_HOME
  if (!home || !isAbsolute(home)) return data
  const ids = new Set([...data.sessions, ...data.orders].map(row => row.session_id))
  ids.delete('')
  if (!ids.size) return data
  try {
    const labels = await readLabels(home)
    if (!labels) return data
    const tasks: [string, string][] = []
    for (const id of ids) {
      if (!Object.hasOwn(labels, id)) continue
      const name = taskLabel.safeParse(labels[id]).data
      if (name) tasks.push([id, name])
    }
    if (tasks.length) return { ...data, local_tasks: tasks }
  } catch {
    // Local labels are optional. The account receipt remains usable without them.
  }
  return data
}
