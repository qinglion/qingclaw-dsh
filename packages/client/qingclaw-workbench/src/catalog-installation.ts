/** Match the catalog's management actions to the installation recorded in the profile. */
import minVersion from 'semver/ranges/min-version.js'
import validRange from 'semver/ranges/valid.js'
import type { BundleInfo, ChangeResult, IncompatiblePlugin } from '@deepseek-ai/dsh-plugin-manager/types'
import { isReservedWorkbenchPackage, marketSource } from './market-source.ts'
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
