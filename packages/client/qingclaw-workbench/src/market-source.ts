/** Distribution identity shared by the catalog parser and installed-source checks. */
export const WORKBENCH_PACKAGE = /^@qinglion\/[a-z0-9][a-z0-9._-]*$/
const numericIdentifier = /(?:0|[1-9]\d*)/.source
const prereleaseIdentifier = /(?:0|[1-9]\d*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)/.source
export const WORKBENCH_VERSION = new RegExp(
  `^${numericIdentifier}\\.${numericIdentifier}\\.${numericIdentifier}`
  + `(?:-${prereleaseIdentifier}(?:\\.${prereleaseIdentifier})*)?`
  + /(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.source,
)

/**
 * The package archive that catalog installations record in the profile manifest.
 * @param registry - the canonical registry base URL.
 * @param name - the catalog package name.
 * @param version - the exact release version.
 * @returns the archive's canonical URL.
 */
export function workbenchArchive(registry: string, name: string, version: string): string {
  return new URL(`${name}/-/${name.split('/')[1]}-${version}.tgz`, registry).href
}

/**
 * Read the saved catalog archive for this exact package.
 * @param registry - the canonical registry base URL.
 * @param name - the installed package name.
 * @param source - the profile dependency's saved source.
 * @returns the saved URL when it identifies a catalog archive from this registry.
 */
export function marketSource(registry: string, name: string, source?: string): string | undefined {
  if (!WORKBENCH_PACKAGE.test(name) || source === undefined) return undefined
  const prefix = workbenchArchive(registry, name, '').slice(0, -'.tgz'.length)
  if (!source.startsWith(prefix) || !source.endsWith('.tgz')) return undefined
  const version = source.slice(prefix.length, -'.tgz'.length)
  return WORKBENCH_VERSION.test(version) && workbenchArchive(registry, name, version) === source ? source : undefined
}
