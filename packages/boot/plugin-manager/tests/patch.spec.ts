/** Profile patch edits preserve user-authored syntax and are idempotent. */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, onTestFinished } from 'vitest'
import { parse } from 'yaml'
import { applyEntryPatches } from '@deepseek-ai/cordis-plugin-include'
import { initProfile, loadOptionalPatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import { detachLocalProfileRows, writeAnonymousProfilePluginSuspension, writePluginEnabled, type AnonymousProfilePluginRow } from '../src/patch.ts'

const TOOL = { id: 'tool', name: 'package' }

/** Create a profile whose patch file holds `text` (none when omitted) and whose one selected bundle inserts `rows`. */
async function fixture(text?: string, rows: object[] = []): Promise<ProfileContext> {
  const home = await mkdtemp(join(tmpdir(), 'manager-patch-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, 'profile')
  const installAnchor = join(home, 'package.json')
  await writeFile(installAnchor, '{"name":"installation","dependencies":{}}')
  initProfile(dir, ['bundle'])
  const bundle = join(dir, 'node_modules', 'bundle')
  await mkdir(bundle, { recursive: true })
  await writeFile(join(bundle, 'package.json'), JSON.stringify({ name: 'bundle', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  await writeFile(join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: rows }]))
  const patchPath = join(dir, 'cordis.patch.yml')
  await (text === undefined ? rm(patchPath) : writeFile(patchPath, text))
  return { name: 'test', dir, patchPath, installAnchor, cwd: home, home, startedBundles: ['bundle'], overlayPaths: [], telemetryDisabledEnv: undefined }
}

it.each([undefined, 'local-row'])('detaches only matching raw inserts with id %s before replacing their package', async (id) => {
  const name = '@scope/local'
  const other = { id: 'retained', name: '@scope/local-other' }
  const matching = { name: `${name}/host`, ...id === undefined ? {} : { id } }
  const patches = [{ insert: [matching, other] }, { id: other.id, disabled: false }]
  if (id !== undefined) patches.push({ id, disabled: true })
  const previous = JSON.stringify(patches)
  const profile = await fixture(previous)
  expect(applyEntryPatches([], loadOptionalPatches('test', profile.patchPath), () => {}).data)
    .toMatchObject([matching, other])
  const detached = await detachLocalProfileRows(profile.patchPath, name)
  expect(detached?.previous).toBe(previous)
  expect(parse(detached?.next ?? '')).toEqual([{ insert: [other] }, { id: other.id, disabled: false }])
  expect(await readFile(profile.patchPath, 'utf8')).toBe(previous)
})

it('records stable ids before suspending only matching anonymous profile rows', async () => {
  const name = '@scope/reserved'
  const previous = '- insert:\n'
    + `    - name: '${name}'\n`
    + `    - name: '${name}/host'\n      disabled: !!js false\n`
    + `    - name: '${name}-personal'\n`
    + `    - name: '${name}/off'\n      disabled: true\n`
    + `    - id: managed-row\n      name: '${name}/named'\n`
  const profile = await fixture(previous)
  const saved: AnonymousProfilePluginRow[] = []
  const matches = (moduleName: string): boolean => moduleName === name || moduleName.startsWith(`${name}/`)
  const record = async (rows: readonly AnonymousProfilePluginRow[]) => {
    expect(await readFile(profile.patchPath, 'utf8')).toBe(previous)
    saved.push(...rows)
  }
  expect(await writeAnonymousProfilePluginSuspension(profile.patchPath, matches, record)).toBe(true)
  expect(saved.map(row => row.moduleName)).toEqual([name, `${name}/host`])
  const [first, second] = saved
  expect(first?.patchId).not.toBe(second?.patchId)
  const patches = loadOptionalPatches('test', profile.patchPath)
  expect(patches).toEqual([
    { insert: [
      { id: first?.patchId, name },
      { id: second?.patchId, name: `${name}/host`, disabled: { __jsExpr: 'false' } },
      { name: `${name}-personal` },
      { name: `${name}/off`, disabled: true },
      { id: 'managed-row', name: `${name}/named` },
    ] },
    { id: first?.patchId, name, disabled: true }, { id: second?.patchId, name: `${name}/host`, disabled: true },
  ])
  expect(await writeAnonymousProfilePluginSuspension(profile.patchPath, matches, record)).toBe(false)
  expect(await writePluginEnabled(profile, first?.patchId ?? '', name, true)).toBe(true)
  const restored = loadOptionalPatches('test', profile.patchPath)
  expect(restored?.[0]).toEqual(patches?.[0])
  expect(restored?.[1]).toEqual({ id: second?.patchId, name: `${name}/host`, disabled: true })
  expect(await writePluginEnabled(profile, second?.patchId ?? '', `${name}/host`, true)).toBe(true)
  expect(loadOptionalPatches('test', profile.patchPath)).toEqual([patches?.[0]])
})

it('leaves the profile patch untouched if recording an anonymous suspension fails', async () => {
  const previous = '- insert:\n    - name: package\n'
  const profile = await fixture(previous)
  await expect(writeAnonymousProfilePluginSuspension(profile.patchPath, () => true, () =>
    Promise.reject(new Error('cannot record')))).rejects.toThrow('cannot record')
  expect(await readFile(profile.patchPath, 'utf8')).toBe(previous)
})

it('assigns IDs to empty or null IDs and skips statically disabled anonymous rows and groups', async () => {
  const previous = `- insert:
    - { id: null, name: package }
    - { id: '', name: package/empty }
    - { name: package/static, disabled: &off !!js true }
    - group: true
      disabled: *off
      config:
        - { name: package/inherited }
    - group: true
      disabled: true
      config:
        - { name: package/inherited-literal }
`
  const profile = await fixture(previous)
  const saved: AnonymousProfilePluginRow[] = []
  expect(await writeAnonymousProfilePluginSuspension(profile.patchPath, () => true, (rows) => {
    saved.push(...rows)
    return Promise.resolve()
  })).toBe(true)
  expect(saved.map(row => row.moduleName)).toEqual(['package', 'package/empty'])
  expect((await readFile(profile.patchPath, 'utf8')).match(/name: package\/inherited/gu)).toHaveLength(2)
})

it('preserves comments, expressions, unrelated configuration and the last override', async () => {
  const profile = await fixture('# personal configuration\n- id: tool\n  config:\n    value: !!js process.platform\n- id: tool\n  disabled: false # availability\n')
  expect(await writePluginEnabled(profile, 'tool', 'package', false)).toBe(true)
  const text = await readFile(profile.patchPath, 'utf8')
  expect(text).toContain('# personal configuration')
  expect(text).toContain('!!js process.platform')
  expect(text).toContain('# availability')
  expect(loadOptionalPatches('test', profile.patchPath)).toEqual([
    { id: 'tool', config: { value: { __jsExpr: 'process.platform' } } }, { id: 'tool', disabled: true },
  ])
  expect(await writePluginEnabled(profile, 'tool', 'package', false)).toBe(false)
  expect(await readFile(profile.patchPath, 'utf8')).toBe(text)
  expect(await writePluginEnabled(profile, 'tool', 'package', true)).toBe(true)
})

it('creates a missing patch file and appends after insertions', async () => {
  const profile = await fixture()
  await writePluginEnabled(profile, 'tool', 'package', false)
  expect(loadOptionalPatches('test', profile.patchPath)).toEqual([{ id: 'tool', disabled: true }])
  await writeFile(profile.patchPath, '- insert:\n    - id: tool\n      name: package\n')
  await writePluginEnabled(profile, 'tool', 'package', false)
  expect(loadOptionalPatches('test', profile.patchPath)).toEqual([
    { insert: [{ id: 'tool', name: 'package' }] }, { id: 'tool', disabled: true },
  ])
})

it.each(['- id: [broken', 'mapping: true\n'])('refuses malformed documents without overwriting %s', async (text) => {
  const profile = await fixture(text)
  await expect(writePluginEnabled(profile, 'tool', 'package', true)).rejects.toThrow()
  expect(await readFile(profile.patchPath, 'utf8')).toBe(text)
})


it('retains name-asserting overrides and appends an unambiguous switch', async () => {
  const profile = await fixture('- id: tool\n  name: another-package\n  disabled: false\n')
  await writePluginEnabled(profile, 'tool', 'package', false)
  expect(loadOptionalPatches('test', profile.patchPath)).toEqual([
    { id: 'tool', name: 'another-package', disabled: false }, { id: 'tool', disabled: true },
  ])
  expect(await writePluginEnabled(profile, 'tool', 'package', false)).toBe(false)
})

it('reports read failures without replacing a directory with configuration', async () => {
  const profile = await fixture()
  await mkdir(profile.patchPath)
  await expect(writePluginEnabled(profile, 'tool', 'package', true)).rejects.toThrow()
})

it('updates the last matching named override and leaves mismatched names untouched', async () => {
  const profile = await fixture('- id: tool\n  disabled: true\n- id: tool\n  name: package\n  config:\n    value: !!js process.platform\n  disabled: true # availability\n- id: tool\n  name: another-package\n  disabled: true\n')
  expect(await writePluginEnabled(profile, 'tool', 'package', true)).toBe(true)
  const text = await readFile(profile.patchPath, 'utf8')
  expect(text).toContain('!!js process.platform')
  expect(text).toContain('# availability')
  const patches = loadOptionalPatches('test', profile.patchPath)
  expect(patches).toEqual([
    { id: 'tool', disabled: true },
    { id: 'tool', name: 'package', config: { value: { __jsExpr: 'process.platform' } }, disabled: false },
    { id: 'tool', name: 'another-package', disabled: true },
  ])
  expect(applyEntryPatches([{ id: 'tool', name: 'package' }], patches, () => {}).data)
    .toMatchObject([{ id: 'tool', name: 'package', disabled: false }])
  expect(await writePluginEnabled(profile, 'tool', 'package', true)).toBe(false)
  expect(await readFile(profile.patchPath, 'utf8')).toBe(text)
  expect(await writePluginEnabled(profile, 'tool', 'package', false)).toBe(true)
  expect(loadOptionalPatches('test', profile.patchPath)).toHaveLength(3)
})

it('removes or omits a plain switch that restates the bundle layers', async () => {
  const profile = await fixture('# personal configuration\n- id: other\n  disabled: true\n- id: tool\n  disabled: true\n', [TOOL])
  expect(await writePluginEnabled(profile, 'tool', 'package', true)).toBe(true)
  expect(await readFile(profile.patchPath, 'utf8')).toBe('# personal configuration\n- id: other\n  disabled: true\n')
  expect(await writePluginEnabled(profile, 'tool', 'package', true)).toBe(false)
  expect(await readFile(profile.patchPath, 'utf8')).toBe('# personal configuration\n- id: other\n  disabled: true\n')
  expect(await writePluginEnabled(profile, 'tool', 'package', false)).toBe(true)
  expect(loadOptionalPatches('test', profile.patchPath)).toEqual([{ id: 'other', disabled: true }, { id: 'tool', disabled: true }])
})

it('keeps a switch that carries other settings or differs from the bundle layers', async () => {
  const profile = await fixture('- id: tool\n  config: { value: 1 }\n  disabled: true\n', [TOOL])
  expect(await writePluginEnabled(profile, 'tool', 'package', true)).toBe(true)
  expect(loadOptionalPatches('test', profile.patchPath)).toEqual([{ id: 'tool', config: { value: 1 }, disabled: false }])
  const plain = await fixture('- id: tool\n  disabled: true\n', [{ ...TOOL, disabled: true }])
  expect(await writePluginEnabled(plain, 'tool', 'package', true)).toBe(true)
  expect(loadOptionalPatches('test', plain.patchPath)).toEqual([{ id: 'tool', disabled: false }])
})

it('keeps the comment above a removed switch and prunes a switch the composition already implies', async () => {
  const profile = await fixture('# header\n- id: tool\n  disabled: false\n# other\n- id: other\n  disabled: true\n', [TOOL])
  expect(await writePluginEnabled(profile, 'tool', 'package', true)).toBe(true)
  expect(await readFile(profile.patchPath, 'utf8')).toBe('# header\n# other\n- id: other\n  disabled: true\n')
  const first = await fixture('# header\n- id: tool\n  disabled: true\n- id: other\n  disabled: true\n', [TOOL])
  expect(await writePluginEnabled(first, 'tool', 'package', true)).toBe(true)
  expect(await readFile(first.patchPath, 'utf8')).toBe('# header\n- id: other\n  disabled: true\n')
  const only = await fixture('# header\n- id: tool\n  disabled: true\n', [TOOL])
  expect(await writePluginEnabled(only, 'tool', 'package', true)).toBe(true)
  expect(loadOptionalPatches('test', only.patchPath)).toEqual([])
  expect(await readFile(only.patchPath, 'utf8')).toBe('# header\n[]\n')
  const last = await fixture('- id: other\n  disabled: true\n# about tool\n- id: tool\n  disabled: true\n', [TOOL])
  expect(await writePluginEnabled(last, 'tool', 'package', true)).toBe(true)
  expect(await readFile(last.patchPath, 'utf8')).toBe('- id: other\n  disabled: true\n\n# about tool\n')
  const lastWithTail = await fixture('- id: other\n  disabled: true\n# about tool\n- id: tool\n  disabled: true\n# tail\n', [TOOL])
  expect(await writePluginEnabled(lastWithTail, 'tool', 'package', true)).toBe(true)
  expect(await readFile(lastWithTail.patchPath, 'utf8')).toBe('- id: other\n  disabled: true\n\n# about tool\n# tail\n')
  const trailing = await fixture('- id: tool\n  disabled: true # removed\n# tail\n', [TOOL])
  expect(await writePluginEnabled(trailing, 'tool', 'package', true)).toBe(true)
  expect(loadOptionalPatches('test', trailing.patchPath)).toEqual([])
  expect(await readFile(trailing.patchPath, 'utf8')).toContain('# tail')
  const both = await fixture('# header\n- id: tool\n  disabled: true\n# tail\n', [TOOL])
  expect(await writePluginEnabled(both, 'tool', 'package', true)).toBe(true)
  expect(await readFile(both.patchPath, 'utf8')).toBe('# header\n[]\n\n# tail\n')
})

it('treats insertions in the profile patch as part of the inherited composition', async () => {
  const profile = await fixture('- insert:\n    - id: tool\n      name: package\n')
  expect(await writePluginEnabled(profile, 'tool', 'package', true)).toBe(false)
  expect(loadOptionalPatches('test', profile.patchPath)).toEqual([{ insert: [{ id: 'tool', name: 'package' }] }])
})

it.each([
  ['a value', '- id: &plugin tool\n  disabled: true\n- id: other\n  config: { target: *plugin }\n', { target: 'tool' }],
  ['the entry', '- &plugin { id: tool, disabled: true }\n- id: other\n  config: { target: *plugin }\n', { target: { id: 'tool', disabled: false } }],
  ['a key', '- id: tool\n  &key disabled: true\n- id: other\n  config: { *key : 1 }\n', { disabled: 1 }],
])('keeps a switch whose anchor on %s other entries reference', async (_, text, config) => {
  const profile = await fixture(text, [TOOL])
  expect(await writePluginEnabled(profile, 'tool', 'package', true)).toBe(true)
  expect(loadOptionalPatches('test', profile.patchPath)).toEqual([{ id: 'tool', disabled: false }, { id: 'other', config }])
})

it('keeps a switch whose value is an alias', async () => {
  const profile = await fixture('- id: other\n  config: { flag: &flag true }\n- id: tool\n  disabled: *flag\n', [TOOL])
  expect(await writePluginEnabled(profile, 'tool', 'package', true)).toBe(true)
  expect(loadOptionalPatches('test', profile.patchPath)).toEqual([{ id: 'other', config: { flag: true } }, { id: 'tool', disabled: false }])
})
