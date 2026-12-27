/** Comment-preserving profile plugin enablement edits and the entry flattening they compare against. */
import { PluginManagerError } from './error.ts'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAlias, isMap, isNode, isScalar, isSeq, parseDocument, type Document, type YAMLMap, type YAMLSeq } from 'yaml'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { composeEntries, loadOptionalPatches, readBundlePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

const ANONYMOUS_PROFILE_PLUGIN_ID = /^dsh-local-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u

/** Flatten only the groups addressable by the profile's patch composer.
 * @param rows Composed top-level entries.
 * @returns Entries in depth-first order.
 */
export function flatten(rows: EntryOptions[]): EntryOptions[] {
  return rows.flatMap(row => [row, ...(row.group && Array.isArray(row.config) ? flatten(row.config as EntryOptions[]) : [])])
}

/** Replace the last matching override or append one after existing insertions. An override that holds only `id` and
 * `disabled`, without anchors, is removed, or not appended, when the bundle layers and the remaining profile patches
 * already give the entry the requested literal `disabled` value; home patches and launch overlays are not consulted.
 * Enabling a previously anonymous row removes its generated name-qualified suspension to restore inherited behavior.
 * @param profile Profile whose patch file is edited and whose selected bundles supply the compared composition.
 * @param id Unique composition entry id.
 * @param name Module name used to match name-qualified overrides.
 * @param enabled Desired entry enablement.
 * @returns Whether the file changed.
 */
export async function writePluginEnabled(profile: ProfileContext, id: string, name: string, enabled: boolean): Promise<boolean> {
  const filename = profile.patchPath
  let text: string
  try {
    text = await readFile(filename, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    text = '[]\n'
  }
  const document = parseDocument(text, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
  })
  const error = document.errors[0]
  if (error !== undefined) throw error
  if (!isSeq(document.contents)) throw new PluginManagerError('Profile patch must be a YAML sequence', 'PLUGIN_MANAGER_PROFILE_READ_FAILED')
  const patches = loadOptionalPatches('dsh', filename) ?? []
  const bundlePatches = readBundlePatches('dsh', profile)
  const items = document.contents.items
  const target = items.findLast((item, index) => {
    if (!isMap(item) || document.getIn([index, 'id']) !== id || item.has('insert')) return false
    const expectedName = document.getIn([index, 'name'])
    return !expectedName || expectedName === name
  })
  // Compares the entry's own literal `disabled`; a `!!js` value never matches, so its override is kept.
  const implied = (index: number): boolean => {
    const row = flatten(composeEntries([[...bundlePatches, ...patches.toSpliced(index, 1)]])).findLast(entry => entry.id === id)
    return row !== undefined && (row.disabled ?? false) === !enabled
  }
  if (isMap(target)) {
    const index = items.indexOf(target)
    const suspended = enabled && ANONYMOUS_PROFILE_PLUGIN_ID.test(id)
      && document.getIn([index, 'name']) === name && document.getIn([index, 'disabled']) === true
    // A removed anchor would leave later aliases unresolved.
    const onlySwitch = target.anchor === undefined && target.items.every(pair => isScalar(pair.key) && isScalar(pair.value)
      && pair.key.anchor === undefined && pair.value.anchor === undefined
      && (pair.key.value === 'id' || pair.key.value === 'disabled' || (suspended && pair.key.value === 'name')))
    if (onlySwitch && (suspended || implied(index))) {
      document.deleteIn([index])
      // The comment above the removed override can be the file header, so it moves to the following item, above an
      // emptied sequence, or after the remaining items.
      const comment = target.commentBefore
      const next = items[index]
      if (comment && isNode(next)) next.commentBefore = next.commentBefore ? `${comment}\n${next.commentBefore}` : comment
      else if (comment && items.length === 0) document.contents.commentBefore = comment
      else if (comment) document.comment = document.comment ? `${comment}\n${document.comment}` : comment
    } else if (document.getIn([index, 'disabled']) === !enabled) {
      return false
    } else {
      document.setIn([index, 'disabled'], !enabled)
    }
  } else {
    if (implied(items.length)) return false
    document.add({ id, disabled: !enabled })
  }
  await writeFileAtomic(filename, String(document), { mode: 0o600 })
  return true
}

/**
 * Prepare removal of raw rows for the exact package replaced by a managed installation.
 * @param filename - profile's own patch file.
 * @param name - package whose existing raw inserts would otherwise shadow its bundle layer.
 * @returns original and replacement text, or undefined if no raw rows matched.
 */
export async function detachLocalProfileRows(filename: string, name: string): Promise<{
  readonly previous: string
  readonly next: string
} | undefined> {
  let previous: string
  try { previous = await readFile(filename, 'utf8') }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
  const parse = (text: string) => parseDocument(text, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
  })
  const document = parse(previous)
  const originalError = document.errors[0]
  if (originalError !== undefined) throw originalError
  if (!isSeq(document.contents)) throw new PluginManagerError('Profile patch must be a YAML sequence', 'PLUGIN_MANAGER_PROFILE_READ_FAILED')
  const removedIds = new Set<string>()
  const keptIds = new Set<string>()
  const matches = (value: unknown): boolean => typeof value === 'string' && (value === name || value.startsWith(`${name}/`))
  function strip(rows: YAMLSeq): number {
    let removed = 0
    for (let index = rows.items.length - 1; index >= 0; index--) {
      const row = rows.items[index]
      if (!isMap(row)) continue
      const id = row.get('id')
      if (matches(row.get('name'))) {
        removed += 1
        if (typeof id === 'string') removedIds.add(id)
        rows.delete(index)
      } else {
        if (typeof id === 'string') keptIds.add(id)
        const config = row.get('config', true)
        if (row.get('group') === true && isSeq(config)) removed += strip(config)
      }
    }
    return removed
  }
  let removed = 0
  for (const patch of document.contents.items) {
    if (!isMap(patch)) continue
    const rows = patch.get('insert', true)
    if (isSeq(rows)) removed += strip(rows)
  }
  if (removed === 0) return undefined
  for (let index = document.contents.items.length - 1; index >= 0; index--) {
    const patch = document.contents.items[index]
    if (!isMap(patch) || patch.has('insert')) continue
    const id = patch.get('id')
    const module = patch.get('name')
    if (typeof id === 'string' && removedIds.has(id) && !keptIds.has(id) && (module === undefined || matches(module))) {
      document.contents.delete(index)
    }
  }
  const next = String(document)
  // A removed anchor may have had consumers elsewhere in the user layer.
  const checked = parse(next)
  const error = checked.errors[0]
  if (error !== undefined) throw error
  checked.toJS()
  return { previous, next }
}


/** A raw profile row whose stable id was assigned while suspending it. */
export interface AnonymousProfilePluginRow {
  readonly patchId: string
  readonly moduleName: string
}

function* insertedProfileRows(document: Document, patches: YAMLSeq): Generator<YAMLMap> {
  function* visit(rows: YAMLSeq): Generator<YAMLMap> {
    for (const row of rows.items) {
      if (!isMap(row)) continue
      const node = row.get('disabled', true)
      const disabled = isAlias(node) ? node.resolve(document) : node
      // Context-dependent expressions are left intact and may enable the row later.
      if (isScalar(disabled) && (disabled.value === true
        || (disabled.tag === 'tag:yaml.org,2002:js' && /^\s*true\s*$/u.test(String(disabled.value))))) continue
      yield row
      const config = row.get('config', true)
      if (row.get('group') === true && isSeq(config)) yield* visit(config)
    }
  }
  for (const patch of patches.items) {
    if (!isMap(patch)) continue
    const insert = patch.get('insert', true)
    if (isSeq(insert)) yield* visit(insert)
  }
}

async function anonymousProfilePluginCandidates(filename: string, match: (moduleName: string) => boolean) {
  let previous: string
  try { previous = await readFile(filename, 'utf8') }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
  const document = parseDocument(previous, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
  })
  const error = document.errors[0]
  if (error !== undefined) throw error
  if (!isSeq(document.contents)) throw new PluginManagerError('Profile patch must be a YAML sequence', 'PLUGIN_MANAGER_PROFILE_READ_FAILED')
  const selected = [...insertedProfileRows(document, document.contents)].flatMap((row) => {
    const id = row.get('id')
    const moduleName = row.get('name')
    if ((id !== undefined && id !== null && id !== '') || row.get('group') === true
      || typeof moduleName !== 'string' || !match(moduleName)) return []
    return [{ row, moduleName }]
  })
  return selected.length === 0 ? undefined : { previous, document, selected }
}

/**
 * Check whether a profile patch has an anonymous row to suspend before starting a manager operation.
 * @param filename - profile patch file to inspect.
 * @param match - pure Host predicate selecting the exact modules to suspend.
 * @returns whether the writer should recheck the patch under the profile lock.
 */
export async function hasAnonymousProfilePluginCandidates(filename: string, match: (moduleName: string) => boolean): Promise<boolean> {
  return await anonymousProfilePluginCandidates(filename, match) !== undefined
}

/**
 * Give matching id-less rows stable ids and disable them while the caller holds the profile writer lock.
 * @param filename - profile patch file to edit.
 * @param match - pure Host predicate selecting the exact modules to suspend.
 * @param beforeSuspend - records the assigned identities before writing the changed patch.
 * @returns whether the profile patch changed.
 */
export async function writeAnonymousProfilePluginSuspension(
  filename: string, match: (moduleName: string) => boolean,
  beforeSuspend: (rows: readonly AnonymousProfilePluginRow[]) => Promise<void>,
): Promise<boolean> {
  const candidate = await anonymousProfilePluginCandidates(filename, match)
  if (candidate === undefined) return false
  const { previous, document, selected } = candidate
  const rows = selected.map(({ row, moduleName }) => {
    const patchId = `dsh-local-${randomUUID()}`
    row.set('id', patchId)
    document.add({ id: patchId, name: moduleName, disabled: true })
    return { patchId, moduleName }
  })
  await beforeSuspend(rows)
  if (await readFile(filename, 'utf8') !== previous) {
    throw new PluginManagerError('The profile patch changed while suspending anonymous plugins.', 'PLUGIN_MANAGER_PROFILE_CONFLICT')
  }
  await writeFileAtomic(filename, String(document), { mode: 0o600 })
  return true
}
