/** Match the catalog's management actions to the installation recorded in the profile. */
import lt from 'semver/functions/lt.js'
import valid from 'semver/functions/valid.js'
import minVersion from 'semver/ranges/min-version.js'
import validRange from 'semver/ranges/valid.js'
import type { BundleInfo, ChangeResult, IncompatiblePlugin } from '@deepseek-ai/dsh-plugin-manager/types'
import { isReservedWorkbenchPackage, marketArchiveVersion, marketSource } from './market-source.ts'
import type { WorkbenchIncompatibleVersion, WorkbenchInstallResult } from './types.ts'

type CatalogBundle = Pick<BundleInfo, 'name' | 'availability' | 'source' | 'enabled' | 'installed'>

/**
 * Identify when the declared runtime requirements can only be met by upgrading the client.
 * @param issue - one rejection from the app-boot evaluator or plugin manager.
 * @returns the rejected versions and any unambiguous supported range and upgrade direction.
 */
export function workbenchVersionIssue(issue: IncompatiblePlugin): WorkbenchIncompatibleVersion {
  const { version, runtimeVersion } = issue
  const ranges = new Set(Object.values(issue.requirements))
  const [requiredRange] = ranges
  if (ranges.size !== 1 || !requiredRange?.trim()) return { version, runtimeVersion }
  const options = { includePrerelease: true, loose: false }
  const valid = validRange(requiredRange, options)
  const minimum = valid === null ? null : minVersion(valid, options)
  return { version, runtimeVersion, requiredRange,
    ...(minimum && minimum.compare(runtimeVersion) > 0 ? { clientTooOld: true } : {}) }
}

/**
 * Carry a package operation's actionable incompatibility details through the market API.
 * @param result - the plugin manager's operation outcome.
 * @returns the version pair and a diagnostic when available.
 */
export function workbenchInstallOutcome(result: Pick<ChangeResult, 'application' | 'error'>): WorkbenchInstallResult {
  const diagnostic = result.error?.diagnostic ?? result.error?.code
  const issue = result.error?.incompatible?.[0]
  const incompatible = issue === undefined ? undefined : workbenchVersionIssue(issue)
  return {
    application: result.application,
    ...diagnostic === undefined ? {} : { diagnostic },
    ...incompatible === undefined ? {} : { incompatible },
  }
}

/**
 * Read the catalog archive or a historical package-name dependency for a reserved workbench.
 * @param registry - the catalog registry that serves canonical workbench archives.
 * @param bundle - the profile inventory record.
 * @returns The managed source to check under the profile writer lock.
 */
export function catalogManagedSource(registry: string, bundle: Pick<CatalogBundle, 'name' | 'availability' | 'source' | 'installed'>): string | undefined {
  if (!bundle.installed || bundle.availability === 'installation' || bundle.source === undefined) return undefined
  const archive = marketSource(registry, bundle.name, bundle.source)
  if (archive !== undefined || !isReservedWorkbenchPackage(bundle.name)) return archive
  const prefix = bundle.name + '@'
  const range = bundle.source.startsWith(prefix) ? bundle.source.slice(prefix.length) : ''
  return range !== '' && !/[:/@\\]/u.test(range) ? bundle.source : undefined
}

/**
 * Whether an existing profile installation can be considered for a switch to its reserved release.
 * @param bundle - the profile inventory record.
 * @returns Whether the catalog may offer to install its own release for this name.
 */
export function isReplaceableWorkbench(bundle: CatalogBundle): boolean {
  if (!isReservedWorkbenchPackage(bundle.name) || bundle.availability === 'installation') return false
  if (bundle.source === undefined) return bundle.availability === 'profile' && bundle.enabled
  return bundle.installed
}

/**
 * Protect both the unpacked version and the profile pin when the account loses access to a preview.
 * @param entry - exact release currently visible to this account.
 * @param installed - active managed installation.
 * @returns whether either existing version is newer than the proposed replacement.
 */
export function wouldDowngrade(entry: { registry: string; packageName: string; version: string },
  installed: { readonly version?: string; readonly source?: string }): boolean {
  const saved = marketArchiveVersion(entry.registry, entry.packageName, installed.source)
  return !!valid(entry.version) && [saved, installed.version].some(value => !!value && !!valid(value) && lt(entry.version, value))
}

/**
 * After an interrupted update, unpacked files can already match the listing while the profile still pins
 * the previous version. Keep that update eligible until the profile has committed it, even if another
 * operation first restores the old files. Never turn a newer installation into a downgrade.
 * @param registry - the registry required by the directory.
 * @param name - catalog package name.
 * @param listed - exact release on offer.
 * @param installed - the inventory captured at admission or read before the write.
 * @returns the version to use for update selection and its execution guard.
 */
export function updateBaseline(registry: string, name: string, listed: string,
  installed?: { readonly version?: string; readonly source?: string }): string | undefined {
  const current = installed?.version
  const saved = marketArchiveVersion(registry, name, installed?.source)
  if (!saved || !current || saved === current || !valid(saved) || !valid(listed)) return current
  if (lt(listed, saved) || (current === listed && lt(saved, listed))) return saved
  return current
}
