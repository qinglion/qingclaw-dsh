/** Match the catalog's management actions to the installation recorded in the profile. */
import type { BundleInfo, ChangeResult } from '@deepseek-ai/dsh-plugin-manager/types'
import { isReservedWorkbenchPackage, marketSource } from './market-source.ts'
import type { WorkbenchInstallResult } from './types.ts'

type CatalogBundle = Pick<BundleInfo, 'name' | 'availability' | 'source' | 'enabled' | 'installed'>

/**
 * Carry a package operation's actionable incompatibility details through the market API.
 * @param result - the plugin manager's operation outcome.
 * @returns the version pair and a diagnostic when available.
 */
export function workbenchInstallOutcome(result: Pick<ChangeResult, 'application' | 'error'>): WorkbenchInstallResult {
  const diagnostic = result.error?.diagnostic ?? result.error?.code
  const issue = result.error?.incompatible?.[0]
  const incompatible = issue === undefined ? undefined : { version: issue.version, runtimeVersion: issue.runtimeVersion }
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
