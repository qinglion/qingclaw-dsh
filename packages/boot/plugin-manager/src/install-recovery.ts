/** An interrupted managed upgrade can leave the package tree ahead of both profile files. */
import { constants } from 'node:fs'
import { createHash } from 'node:crypto'
import { cp, lstat, mkdir, mkdtemp, readFile, rename, rm, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import semver from 'semver'
import { parse } from 'yaml'
import { z } from 'zod'
import { PluginManagerError } from './error.ts'
import { parseInstallSpec } from './install-spec.ts'

const manager = '.plugin-manager'
const marker = 'pending-upgrade.json'
const journal = z.strictObject({
  name: z.string(), version: z.string(), backup: z.string().regex(/^upgrade-[a-zA-Z0-9]{6}$/),
  manifest: z.string(), lock: z.string().nullable(), installedLock: z.string().nullable(),
})
const manifest = z.looseObject({ dependencies: z.record(z.string(), z.string()) })
const identity = z.object({ name: z.string(), version: z.string() })
const importer = z.object({
  importers: z.object({ '.': z.object({ dependencies: z.record(z.string(), z.unknown()) }) }),
})
const dependency = z.object({ specifier: z.string(), version: z.string() })

function unsafe(reason: string, cause?: unknown): PluginManagerError {
  return new PluginManagerError('Cannot recover the previous plugin installation: ' + reason
    + '. Check the profile and retry before installing other plugins.', 'PLUGIN_MANAGER_RECOVERY_FAILED', { cause })
}

async function state(path: string) {
  try { return await lstat(path) }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

/** No record can redirect a write through a linked scope, node_modules, or manager directory. */
async function folder(dir: string, ...parts: string[]): Promise<string> {
  let path = dir
  for (const part of parts) {
    path = join(path, part)
    if (!await state(path)) await mkdir(path, { mode: 0o700 })
    if (!(await lstat(path)).isDirectory()) throw unsafe('expected a directory at ' + path)
  }
  return path
}

function checkedName(name: string): string {
  const parsed = parseInstallSpec(name)
  if (parsed.kind !== 'registry' || parsed.name !== name) throw unsafe('invalid package name')
  return name
}

/** Only an exact registry pin or the canonical archive for that same package fixes a version. */
function pinnedVersion(name: string, spec: string): string | undefined {
  if (semver.parse(spec)?.raw === spec) return spec
  if (!spec.startsWith('https://') || !spec.endsWith('.tgz') || !URL.canParse(spec)) return undefined
  const url = new URL(spec)
  const prefix = '/' + name + '/-/' + basename(name) + '-'
  if (url.search || url.hash || url.username || url.password || !url.pathname.startsWith(prefix)) return undefined
  const version = url.pathname.slice(prefix.length, -4)
  if (semver.parse(version)?.raw === version) return version
  return undefined
}

async function packageIdentity(path: string) {
  const file = join(path, 'package.json')
  if (!(await state(path))?.isDirectory() || !(await state(file))?.isFile()) return undefined
  return identity.parse(JSON.parse(await readFile(file, 'utf8')))
}

/** pnpm may have published a different hoisted tree before the public profile lockfile was replaced. */
async function installedLock(dir: string): Promise<string | null> {
  const root = join(dir, 'node_modules', '.pnpm')
  const file = join(root, 'lock.yaml')
  if (!(await state(root))?.isDirectory() || !(await state(file))?.isFile()) return null
  return createHash('sha256').update(await readFile(file)).digest('hex')
}

/** Packages whose pinned source and lock agree but whose installed copy is a different version.
 * @param dir Locked profile.
 * @param dependencies Current manifest's normal direct dependencies.
 * @param target The package being replaced, validated by the install itself.
 * @param lock Saved pnpm lockfile, or undefined in a new profile.
 * @param installedBefore Direct package manifests already read before the run.
 * @returns Only previously managed installations. Never infers ownership from a directory name.
 */
export async function inconsistentPackages(
  dir: string, dependencies: Record<string, string>, target: string, lock: string | undefined,
  installedBefore: ReadonlyMap<string, string | undefined>,
): Promise<Map<string, string>> {
  const wrong = new Map<string, string>()
  if (lock === undefined) return wrong
  for (const [name, spec] of Object.entries(dependencies)) {
    if (name === target) continue
    const version = pinnedVersion(name, spec)
    if (version === undefined) continue
    const text = installedBefore.get(name)
    if (!text) continue
    let installed: unknown
    try { installed = JSON.parse(text) }
    catch (_malformed) { continue /* The normal validation reports malformed packages. */ }
    const parsed = identity.safeParse(installed)
    if (!parsed.success || parsed.data.name !== name || parsed.data.version === version) continue
    const parts = checkedName(name).split('/')
    const parent = await folder(dir, 'node_modules', ...parts.slice(0, -1))
    if ((await lstat(join(parent, basename(name)))).isDirectory()) wrong.set(name, version)
  }
  if (wrong.size === 0) return wrong
  const entries = importer.parse(parse(lock, { maxAliasCount: 0 })).importers['.'].dependencies
  for (const [name, version] of wrong) {
    const entry = dependency.safeParse(entries[name])
    if (!entry.success || entry.data.specifier !== dependencies[name]
      || (entry.data.version.split('(')[0] !== version && entry.data.version !== entry.data.specifier)) {
      throw unsafe('manifest and lock disagree about ' + name)
    }
  }
  return wrong
}

/** The marker for an interrupted upgrade.
 * @param dir Profile directory.
 * @returns The fixed path inspected before changing the profile.
 */
export function upgradeRecordPath(dir: string): string {
  return join(dir, manager, marker)
}

/** Clear the durable decision before disposing of the no-longer-needed backup. */
async function finish(dir: string, archive: string): Promise<void> {
  await unlink(upgradeRecordPath(dir))
  try { await rm(archive, { recursive: true, force: true }) }
  catch (_cleanupFailed) { /* The marker was removed. A leftover private copy is never replayed. */ }
}

const copy = { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true, mode: constants.COPYFILE_FICLONE }

/**
 * Save the managed direct package before an upgrade. Local projects and links have their own protection.
 * @param dir Profile under the package writer lock.
 * @param target The bundle expected by the caller.
 * @param files Manifest and lockfile before invoking pnpm.
 * @returns Commit after package validation, or undefined when there is no registry package to replace.
 */
export async function checkpointUpgrade(
  dir: string, target: { name: string; version: string }, files: ReadonlyMap<string, string | undefined>,
): Promise<(() => Promise<void>) | undefined> {
  const text = files.get(join(dir, 'package.json'))
  if (text === undefined) return undefined
  const before = manifest.safeParse(JSON.parse(text))
  if (!before.success) return undefined
  const spec = before.data.dependencies[target.name]
  if (!spec || pinnedVersion(target.name, spec) === undefined) return undefined
  const parts = checkedName(target.name).split('/')
  const parent = await folder(dir, 'node_modules', ...parts.slice(0, -1))
  const source = join(parent, basename(target.name))
  const installed = await packageIdentity(source)
  if (installed?.name !== target.name) return undefined
  const root = await folder(dir, manager)
  const archive = await mkdtemp(join(root, 'upgrade-'))
  try {
    await cp(source, join(archive, 'package'), copy)
    const data = { name: target.name, version: target.version, backup: basename(archive), installedLock: await installedLock(dir),
      manifest: text, lock: files.get(join(dir, 'pnpm-lock.yaml')) ?? null }
    await writeFileAtomic(upgradeRecordPath(dir), JSON.stringify(data), { mode: 0o600, durable: true })
  } catch (cause) {
    // Directory sync may fail after a durable rename has already published the marker.
    if (!await state(upgradeRecordPath(dir))) await rm(archive, { force: true, recursive: true })
    throw unsafe('could not save ' + target.name, cause)
  }
  return () => finish(dir, archive)
}

/**
 * Restore an abandoned managed upgrade while holding the package lock and after its process tree stopped.
 * @param dir The profile containing the marker. The writer retries incomplete restoration on the next attempt.
 * @param reconcile Reinstall the previous dependency graph when the installed tree's lock changed.
 */
export async function recoverUpgrade(dir: string, reconcile: () => Promise<void>): Promise<void> {
  const path = upgradeRecordPath(dir)
  const record = await state(path)
  if (!record) return
  if (!record.isFile() || !(await lstat(join(dir, manager))).isDirectory()) throw unsafe('unexpected recovery file')
  try {
    const data = journal.parse(JSON.parse(await readFile(path, 'utf8')))
    const parts = checkedName(data.name).split('/')
    const archive = join(dir, manager, data.backup)
    const source = join(archive, 'package')
    if (!(await lstat(archive)).isDirectory()) throw unsafe('invalid backup directory')
    const saved = await packageIdentity(source)
    const previous = manifest.parse(JSON.parse(data.manifest))
    const spec = previous.dependencies[data.name]
    const pinned = spec && pinnedVersion(data.name, spec)
    if (!spec || !pinned || saved?.name !== data.name) throw unsafe('invalid saved package')
    const file = join(dir, 'package.json')
    const current = manifest.parse(JSON.parse(await readFile(file, 'utf8')))
    const changed = current.dependencies[data.name]
    if (changed !== spec && (!changed || pinnedVersion(data.name, changed) !== data.version)) {
      throw unsafe('the package source changed')
    }
    current.dependencies[data.name] = spec
    if (!isDeepStrictEqual(current, previous)) throw unsafe('the profile changed outside the upgrade')
    const parent = await folder(dir, 'node_modules', ...parts.slice(0, -1))
    const target = join(parent, basename(data.name))
    const now = await state(target)
    if (now && !now.isDirectory()) throw unsafe('the installation path is linked or invalid')
    const occupant = await packageIdentity(target)
    if (occupant && (occupant.name !== data.name || ![saved.version, pinned, data.version].includes(occupant.version))) {
      throw unsafe('a different package now occupies the upgrade target')
    }
    const staging = await mkdtemp(join(archive, 'restore-'))
    await cp(source, join(staging, 'original'), copy)
    if (now) await rename(target, join(staging, 'rejected'))
    await rename(join(staging, 'original'), target)
    await writeFileAtomic(file, data.manifest, { mode: 0o600 })
    const lock = join(dir, 'pnpm-lock.yaml')
    if (data.lock === null) await rm(lock, { force: true })
    else await writeFileAtomic(lock, data.lock, { mode: 0o600 })
    if (data.lock !== null && (saved.version !== pinned || data.installedLock !== await installedLock(dir))) {
      await reconcile()
      const restored = await packageIdentity(target)
      if (restored?.name !== data.name || restored.version !== pinned) {
        throw unsafe('the reinstalled package does not match the previous pin')
      }
    }
    await finish(dir, archive)
  } catch (cause) {
    if (cause instanceof PluginManagerError) throw cause
    throw unsafe('the saved upgrade could not be restored', cause)
  }
}
