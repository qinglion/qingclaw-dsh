/** Preserve the two legacy storage units before the Desktop Host upgrades them in place. */
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { HarnessError } from '@deepseek-ai/dsh-error'

/** A failed backup prevents launch so the same source can be retried safely. */
export class MigrationBackupError extends HarnessError {
  /** @param options - Filesystem failure, when the backup could not be written or read. */
  constructor(options?: ErrorOptions) {
    super('Desktop could not preserve the pre-migration storage files.', 'DESKTOP_MIGRATION_BACKUP_FAILED', options)
  }
}

async function exists(path: string, type: 'file' | 'directory'): Promise<boolean> {
  const stat = await lstat(path).catch((cause: unknown) => {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined
    throw cause
  })
  if (!stat) return false
  if (type === 'file' ? !stat.isFile() : !stat.isDirectory()) throw new MigrationBackupError()
  return true
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function migrationState(name: string, data: Buffer): 'legacy' | 'partial' | undefined {
  // Leave unsupported versions and malformed documents to the storage backend's own validation.
  let document: unknown
  try { document = JSON.parse(data.toString('utf8')) }
  catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
  if (!record(document) || !record(document.unit) || document.unit.name !== name) return undefined
  const version = document.unit.version
  if (version === 2 || (name === 'schedule' && version === 1)) return 'legacy'
  // Each persisted record upgrades the unit header. Older records can remain after an interruption.
  if (version !== 3 || !record(document.tables)) return undefined
  const rows = name === 'workspace' ? document.tables.workspaces : document.tables.tasks
  if (!record(rows)) return undefined
  for (const row of Object.values(rows)) {
    if (!record(row)) continue
    if (name === 'workspace' && typeof row.path === 'string') return 'partial'
    if (name === 'schedule' && record(row.target) && record(row.target.create)
      && !('destination' in row.target.create) && typeof row.target.create.cwd === 'string') return 'partial'
  }
  return undefined
}

async function preserve(home: string): Promise<void> {
  const source = join(home, 'storages')
  if (!await exists(source, 'directory')) return
  const directory = join(home, 'pre-v3-backups')
  const originals = new Map<string, Buffer>()
  // A schedule can remain at v2 until its first delivery, independently of workspace migration.
  for (const name of ['workspace', 'schedule']) {
    const path = join(source, name + '.json')
    if (!await exists(path, 'file')) continue
    const bytes = await readFile(path)
    const state = migrationState(name, bytes)
    if (!state) continue
    // Ambiguous task directories can persist in v3. Retain the first such snapshot only.
    const suffix = state === 'partial' ? 'partial-v3' : createHash('sha256').update(bytes).digest('hex')
    const backup = join(directory, name + '-' + suffix + '.json')
    const saved = await exists(directory, 'directory') && await exists(backup, 'file')
    if (saved && state === 'partial') {
      if (migrationState(name, await readFile(backup)) !== 'partial') throw new MigrationBackupError()
      continue
    }
    originals.set(path, bytes)
    if (!saved) await writeFileAtomic(backup, bytes, { mode: 0o600, dirMode: 0o700, durable: true })
    if (!bytes.equals(await readFile(backup))) throw new MigrationBackupError()
  }
  for (const [path, bytes] of originals) {
    if (!bytes.equals(await readFile(path))) throw new MigrationBackupError()
  }
}

/**
 * Run under the Desktop profile lock before any Host starts. Only the default JSON
 * workspace and schedule files change format. Session and attachment files stay in place.
 * @param home - The isolated Harness home selected by Electron.
 * @throws MigrationBackupError if a legacy file cannot be preserved and verified.
 */
export async function backupBeforeStorageMigration(home: string): Promise<void> {
  try { await preserve(home) }
  catch (cause) {
    if (cause instanceof MigrationBackupError) throw cause
    throw new MigrationBackupError({ cause })
  }
}
