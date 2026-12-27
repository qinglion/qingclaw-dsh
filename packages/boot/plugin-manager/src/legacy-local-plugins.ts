/** Preserve configured profile plugins that were copied into node_modules outside pnpm. */
import { PluginManagerError } from './error.ts'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { composeEntries, loadOptionalPatches, readProfileManifest, type ProfileManifest } from '@deepseek-ai/dsh-app-boot'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { parse } from 'yaml'
import { InvalidInstallSpecError, parseInstallSpec } from './install-spec.ts'

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

async function statIfPresent(path: string) {
  try { return await lstat(path) }
  catch (error) {
    if (isCode(error, 'ENOENT')) return undefined
    throw error
  }
}

async function readIfPresent(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8') }
  catch (error) {
    if (isCode(error, 'ENOENT')) return undefined
    throw error
  }
}

/** Follow only real directories below the already resolved profile root. */
async function directory(root: string, parts: readonly string[], create = false): Promise<string | undefined> {
  let path = root
  for (const part of parts) {
    path = join(path, part)
    let state = await statIfPresent(path)
    if (state === undefined && create) {
      try { await mkdir(path, { mode: 0o700 }) }
      catch (error) { if (!isCode(error, 'EEXIST')) throw error }
      state = await statIfPresent(path)
    }
    if (state?.isDirectory() !== true) return undefined
  }
  return path
}

function packageName(specifier: string): string | undefined {
  const parts = specifier.split('/')
  const name = parts.slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
  try {
    const parsed = parseInstallSpec(name)
    return parsed.kind === 'registry' && parsed.spec === name && parsed.range === undefined ? parsed.name : undefined
  } catch (error) {
    if (error instanceof InvalidInstallSpecError) return undefined
    throw error
  }
}

function dependencyName(specifier: string): string | undefined {
  const bare = specifier.replace(/^\//, '')
  const at = bare.indexOf('@', 1)
  return packageName(at === -1 ? bare : bare.slice(0, at))
}

function referencedPackages(profile: string): ReadonlySet<string> {
  const patches = loadOptionalPatches('dsh', join(profile, 'cordis.patch.yml')) ?? []
  const entries = composeEntries([patches]).flatMap(function visit(entry): typeof entry[] {
    return entry.group && Array.isArray(entry.config) ? entry.config.flatMap(visit) : [entry]
  })
  const rowsByIdentity = new Map(entries.map(entry => [entry.id || entry, entry]))
  const names = new Set<string>()
  for (const entry of rowsByIdentity.values()) {
    const name = typeof entry.name === 'string' ? packageName(entry.name) : undefined
    if (name !== undefined) names.add(name)
  }
  for (const selected of readProfileManifest('dsh', profile).dsh?.profile?.bundles ?? []) {
    if (packageName(selected) === selected) names.add(selected)
  }
  return names
}

type DependencyManifest = ProfileManifest & {
  readonly devDependencies?: Record<string, string>
  readonly optionalDependencies?: Record<string, string>
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

async function managedPackages(profile: string): Promise<(name: string) => boolean> {
  const manifest: DependencyManifest = readProfileManifest('dsh', profile)
  const names = new Set<string>()
  for (const dependencies of [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies, manifest.peerDependencies]) {
    for (const [name, spec] of Object.entries(dependencies ?? {})) {
      names.add(name)
      if (typeof spec === 'string' && spec.startsWith('npm:')) {
        const alias = dependencyName(spec.slice(4))
        if (alias !== undefined) names.add(alias)
      }
    }
  }

  const lockfiles = [join(profile, 'pnpm-lock.yaml')]
  const virtualStore = await directory(profile, ['node_modules', '.pnpm'])
  if (virtualStore !== undefined) lockfiles.push(join(virtualStore, 'lock.yaml'))
  for (const path of lockfiles) {
    const contents = await readIfPresent(path)
    if (contents === undefined) continue
    const lockfile: unknown = parse(contents, { maxAliasCount: 0 })
    if (!record(lockfile)
      || (lockfile.packages != null && !record(lockfile.packages))
      || (lockfile.snapshots != null && !record(lockfile.snapshots))) {
      throw new PluginManagerError(`dsh: cannot inspect dependency ownership in ${path} while preserving local plugins`, 'PLUGIN_MANAGER_PROFILE_READ_FAILED')
    }
    for (const section of [lockfile.packages, lockfile.snapshots]) {
      if (!record(section)) continue
      for (const [key, entry] of Object.entries(section)) {
        const name = dependencyName(key)
        if (name !== undefined) names.add(name)
        if (record(entry) && typeof entry.name === 'string') names.add(entry.name)
      }
    }
  }
  return name => names.has(name)
}

/** Compare backup contents without following links or copying external data. */
async function fingerprint(root: string): Promise<string> {
  const hash = createHash('sha256')
  if (!(await lstat(root)).isDirectory()) throw new PluginManagerError(`dsh: local plugin directory changed at ${root}`, 'PLUGIN_MANAGER_PROFILE_CONFLICT')
  async function visit(path: string): Promise<void> {
    for (const name of (await readdir(path)).sort()) {
      const child = join(path, name)
      const state = await lstat(child)
      hash.update(JSON.stringify([relative(root, child), state.mode]))
      if (state.isDirectory()) await visit(child)
      else if (state.isFile()) {
        const file = createHash('sha256')
        for await (const bytes of createReadStream(child) as AsyncIterable<Buffer>) file.update(bytes)
        hash.update(file.digest())
      } else if (state.isSymbolicLink()) {
        const target = await readlink(child)
        const inside = relative(root, resolve(dirname(child), target))
        if (isAbsolute(target) || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
          throw new PluginManagerError(`dsh: local plugin contains an external symlink at ${child}; install the original project to keep using it`, 'PLUGIN_MANAGER_UNSAFE_SOURCE')
        }
        hash.update(JSON.stringify(target))
      } else {
        throw new PluginManagerError(`dsh: local plugin contains an unsupported file at ${child}; install the original project to keep using it`, 'PLUGIN_MANAGER_UNSAFE_SOURCE')
      }
    }
  }
  await visit(root)
  return hash.digest('hex')
}

async function validPackage(directory: string, name: string): Promise<boolean> {
  const path = join(directory, 'package.json')
  if ((await statIfPresent(path))?.isFile() !== true) return false
  const manifest: unknown = JSON.parse(await readFile(path, 'utf8'))
  return record(manifest) && manifest.name === name && typeof manifest.version === 'string'
}

const archiveBase = ['.plugin-manager', 'legacy-local-plugins']

async function readSnapshot(archive: string, name: string): Promise<string | undefined> {
  const pointer = join(archive, 'current')
  if ((await statIfPresent(pointer))?.isFile() !== true) return undefined
  const generation = (await readFile(pointer, 'utf8')).trim()
  if (!/^copy-[a-zA-Z0-9]{6}$/.test(generation)) {
    throw new PluginManagerError(`dsh: cannot identify the saved local plugin ${name} in ${archive}`, 'PLUGIN_MANAGER_RECOVERY_FAILED')
  }
  const saved = await directory(archive, [generation, 'package'])
  if (saved === undefined || !await validPackage(saved, name)) {
    throw new PluginManagerError(`dsh: cannot read the saved local plugin ${name} in ${archive}`, 'PLUGIN_MANAGER_RECOVERY_FAILED')
  }
  return saved
}

async function saveSnapshot(archive: string, source: string, name: string, previous?: string): Promise<string> {
  const contents = await fingerprint(source)
  if (previous !== undefined && contents === await fingerprint(previous)) return previous
  const staging = await mkdtemp(join(archive, 'copy-'))
  const saved = join(staging, 'package')
  try {
    await cp(source, saved, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true })
    if (contents !== await fingerprint(saved)) throw new PluginManagerError(`dsh: local plugin ${name} changed while it was copied`, 'PLUGIN_MANAGER_PROFILE_CONFLICT')
    await writeFileAtomic(join(archive, 'current'), basename(staging) + '\n', { mode: 0o600 })
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
  return saved
}

function installedInApplication(installAnchor: string, name: string): boolean {
  const searchPaths = createRequire(installAnchor).resolve.paths(name)
  return searchPaths === null || searchPaths.some(path => existsSync(join(path, name, 'package.json')))
}

async function preservePackage(profile: string, name: string, missingOnly: boolean): Promise<string | undefined> {
  const parts = name.split('/')
  const parent = await directory(profile, ['node_modules', ...parts.slice(0, -1)])
  const primary = parent === undefined ? undefined : join(parent, basename(name))
  const state = primary === undefined ? undefined : await statIfPresent(primary)
  if (missingOnly && state !== undefined) return undefined
  const existingArchive = await directory(profile, [...archiveBase, ...parts])
  const previous = existingArchive === undefined ? undefined : await readSnapshot(existingArchive, name)
  if (state !== undefined && !state.isDirectory()) {
    if (!state.isSymbolicLink() || primary === undefined || previous === undefined) return undefined
    try { return await realpath(primary) === previous ? previous : undefined }
    catch (error) {
      if (isCode(error, 'ENOENT')) return undefined
      throw error
    }
  }
  let source = primary
  if (state === undefined) {
    if (previous !== undefined) return previous
    source = await directory(profile, ['node_modules', '.ignored', ...parts])
  }
  if (source === undefined) return undefined
  if (!await validPackage(source, name)) {
    throw new PluginManagerError(`dsh: configured local plugin ${name} does not match ${join(source, 'package.json')}`, 'PLUGIN_MANAGER_PROFILE_CONFLICT')
  }
  const archive = existingArchive ?? await directory(profile, [...archiveBase, ...parts], true)
  if (archive === undefined) throw new PluginManagerError(`dsh: cannot preserve local plugin ${name} outside node_modules`, 'PLUGIN_MANAGER_UNSAFE_SOURCE')
  return saveSnapshot(archive, source, name, previous)
}

async function restorePackage(profile: string, name: string, source: string): Promise<void> {
  const parts = name.split('/')
  const parent = await directory(profile, ['node_modules', ...parts.slice(0, -1)], true)
  if (parent === undefined) throw new PluginManagerError(`dsh: cannot restore local plugin ${name} inside node_modules`, 'PLUGIN_MANAGER_UNSAFE_SOURCE')
  const target = join(parent, basename(name))
  if (await statIfPresent(target) !== undefined) return
  try { await symlink(source, target, process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) { if (!isCode(error, 'EEXIST')) throw error }
}

/** A package run's saved local copies and the once-settled restore operation. */
export interface LegacyLocalPluginProtection extends AsyncDisposable {
  readonly names: ReadonlySet<string>
}

/**
 * Save each explicitly configured unmanaged package before pnpm can move it to .ignored. The caller holds
 * the profile package lock through preservation, reconciliation, and restoration. Restoring never rewrites
 * dependencies or the raw patch. It links a saved copy only if the name is still referenced, absent, and unmanaged.
 * @param dir - directory containing the profile manifest, user patch and package tree.
 * @param installAnchor - absolute path used to resolve packages belonging to the application.
 * @param options - use missingOnly to recover missing packages on startup and report individual failures via onWarning.
 * @returns the preserved package names and an idempotent disposer to invoke once pnpm exits or fails.
 */
export async function preserveLegacyLocalPlugins(
  dir: string, installAnchor: string,
  options?: {
    readonly missingOnly?: boolean
    readonly onWarning?: (name: string, error: unknown) => void
    readonly stagedReplacement?: string
  },
): Promise<LegacyLocalPluginProtection> {
  const profile = await realpath(dir)
  const referenced = referencedPackages(profile)
  const saved = new Map<string, string>()
  const warnOnStartup = (name: string, error: unknown): void => {
    if (options?.missingOnly !== true) throw error
    options.onWarning?.(name, error)
  }
  if (referenced.size > 0) {
    const managed = await managedPackages(profile)
    for (const name of referenced) {
      try {
        if (name === options?.stagedReplacement || managed(name) || installedInApplication(installAnchor, name)) continue
        const source = await preservePackage(profile, name, options?.missingOnly === true)
        if (source !== undefined) saved.set(name, source)
      } catch (error) { warnOnStartup(name, error) }
    }
  }
  const restore = async (): Promise<void> => {
    if (saved.size === 0) return
    const stillReferenced = referencedPackages(profile)
    const nowManaged = await managedPackages(profile)
    for (const [name, source] of saved) {
      if (!stillReferenced.has(name) || nowManaged(name)) continue
      try { await restorePackage(profile, name, source) }
      catch (error) { warnOnStartup(name, error) }
    }
  }
  return { names: new Set(saved.keys()), [Symbol.asyncDispose]: restore }
}

/**
 * Keep one exact profile package recoverable during an explicit replacement from another source.
 * @param dir - profile whose package writer lock the caller holds.
 * @param installAnchor - installation ownership anchor.
 * @param name - exact package name the caller checked against the current dependency.
 * @param prior - previous managed dependency and optional local repository or tarball path.
 * @returns rollback for a saved installation, or undefined when no previous copy exists.
 */
export async function stageLocalReplacement(
  dir: string, installAnchor: string, name: string, prior?: { readonly sourcePath?: string },
): Promise<(() => Promise<void>) | undefined> {
  if (packageName(name) !== name || installedInApplication(installAnchor, name)) {
    throw new PluginManagerError(`dsh: ${name} cannot replace a local profile package`, 'PLUGIN_MANAGER_PROFILE_CONFLICT')
  }
  const profile = await realpath(dir)
  const parts = name.split('/')
  const modules = join(profile, 'node_modules')
  const parentParts = ['node_modules', ...parts.slice(0, -1)]
  const leaf = basename(name)
  const parent = await directory(profile, parentParts)
  const target = parent === undefined ? undefined : join(parent, leaf)
  const state = target === undefined ? undefined : await statIfPresent(target)
  const localSource = prior?.sourcePath
  let resolvedSource: string | undefined
  if (localSource !== undefined) {
    resolvedSource = await realpath(localSource).catch((error: unknown) => {
      if (isCode(error, 'ENOENT')) return undefined
      throw error
    })
    const within = relative(modules, resolvedSource ?? localSource)
    if (within === '' || (within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within))) {
      throw new PluginManagerError(`dsh: the source of ${name} is inside node_modules; save the source outside the profile package tree before replacing it`, 'PLUGIN_MANAGER_UNSAFE_SOURCE')
    }
  }
  let original: string | undefined
  if (prior === undefined) {
    if ((await managedPackages(profile))(name)) throw new PluginManagerError(`dsh: ${name} belongs to the profile dependency tree`, 'PLUGIN_MANAGER_UNSAFE_SOURCE')
    if (referencedPackages(profile).has(name)) original = await preservePackage(profile, name, false)
    if (original === undefined && state === undefined) return undefined
    if (original === undefined && state?.isDirectory() !== true) {
      throw new PluginManagerError(`dsh: cannot identify the existing local copy of ${name} at ${target}; inspect it before replacing the package`, 'PLUGIN_MANAGER_PROFILE_CONFLICT')
    }
  }
  const archive = await directory(profile, ['.plugin-manager', 'replaced-local-plugins', ...parts], true)
  if (archive === undefined) throw new PluginManagerError(`dsh: cannot preserve local plugin ${name} before replacing it`, 'PLUGIN_MANAGER_RECOVERY_FAILED')
  if (target !== undefined && state !== undefined && original === undefined) {
    const resolved = await realpath(target)
    if (!await validPackage(resolved, name)) throw new PluginManagerError(`dsh: the installed local copy of ${name} changed`, 'PLUGIN_MANAGER_PROFILE_CONFLICT')
    original = state.isSymbolicLink() && resolved === resolvedSource
      ? resolved : await saveSnapshot(archive, resolved, name, await readSnapshot(archive, name))
  }
  return async () => {
    const parent = await directory(profile, parentParts, true)
    if (parent === undefined) throw new PluginManagerError(`dsh: cannot restore the previous copy of ${name}`, 'PLUGIN_MANAGER_RECOVERY_FAILED')
    const target = join(parent, leaf)
    if (await statIfPresent(target) !== undefined) {
      const current = await realpath(target).catch((error: unknown) => {
        if (isCode(error, 'ENOENT')) return undefined
        throw error
      })
      if (original !== undefined && current !== undefined) {
        if (current === original || await fingerprint(current).catch(() => undefined) === await fingerprint(original)) return
      }
      const rejected = await mkdtemp(join(archive, 'rejected-'))
      await rename(target, join(rejected, 'package'))
    }
    if (original !== undefined) await restorePackage(profile, name, original)
  }
}
