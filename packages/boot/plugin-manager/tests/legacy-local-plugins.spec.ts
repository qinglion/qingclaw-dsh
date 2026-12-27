import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { preserveLegacyLocalPlugins } from '../src/legacy-local-plugins.ts'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function setup(entries: Readonly<Record<string, boolean>>, dependencies = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-legacy-local-'))
  directories.push(root)
  const profile = join(root, 'profile')
  const install = join(root, 'app')
  await mkdir(profile)
  await mkdir(install)
  const installAnchor = join(install, 'package.json')
  await writeFile(installAnchor, '{"name":"fixture-app"}')
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'fixture-profile', dependencies }))
  const patch = join(profile, 'cordis.patch.yml')
  const insert = Object.entries(entries).map(([name, disabled]) => ({ id: randomUUID(), name, disabled }))
  await writeFile(patch, JSON.stringify([{ insert }]))
  return { root, install, profile, patch,
    preserve: (missingOnly = false, onWarning?: (name: string, error: unknown) => void) =>
      preserveLegacyLocalPlugins(profile, installAnchor, onWarning === undefined ? { missingOnly } : { missingOnly, onWarning }),
  }
}

async function createPackage(dir: string, name: string, code: string) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
  await writeFile(join(dir, 'index.js'), code)
}

it('restores current content after reconciliation moves a copied bundle into .ignored', async () => {
  const name = '@local/lawyer-workbench'
  const { profile, preserve } = await setup({ [name]: false })
  const modules = join(profile, 'node_modules')
  const primary = join(modules, name)
  const ignored = join(modules, '.ignored', name)
  await createPackage(primary, name, 'first local edit')
  const first = await preserve()
  expect([...first.names]).toEqual([name])
  await mkdir(dirname(ignored), { recursive: true })
  await rename(primary, ignored)
  await first[Symbol.asyncDispose]()
  expect(await readFile(join(primary, 'index.js'), 'utf8')).toBe('first local edit')
  expect(await readFile(join(ignored, 'index.js'), 'utf8')).toBe('first local edit')

  await writeFile(join(primary, 'index.js'), 'next local edit')
  const second = await preserve()
  await rm(primary)
  await second[Symbol.asyncDispose]()
  expect(await readFile(join(primary, 'index.js'), 'utf8')).toBe('next local edit')
  expect(await readFile(join(ignored, 'index.js'), 'utf8')).toBe('first local edit')
})

it('recovers a referenced disabled package from .ignored without restoring unreferenced files', async () => {
  const name = '@author/personal'
  const { profile, preserve } = await setup({ [name]: true })
  const modules = join(profile, 'node_modules')
  const ignored = join(modules, '.ignored')
  await createPackage(join(ignored, name), name, 'still disabled')
  await createPackage(join(ignored, '@author/unreferenced'), '@author/unreferenced', 'unreferenced')
  const run = await preserve()
  await run[Symbol.asyncDispose]()
  expect(await readFile(join(modules, name, 'index.js'), 'utf8')).toBe('still disabled')
  await expect(readFile(join(modules, '@author/unreferenced', 'index.js'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
})

it('rebuilds links for missing packages at startup without archiving intact packages', async () => {
  const ready = '@local/ready'
  const missing = '@local/moved'
  const { profile, preserve } = await setup({ [ready]: false, [missing]: false })
  const modules = join(profile, 'node_modules')
  await createPackage(join(modules, ready), ready, 'still installed')
  await createPackage(join(modules, '.ignored', missing), missing, 'recovered')
  const run = await preserve(true)
  expect([...run.names]).toEqual([missing])
  await run[Symbol.asyncDispose]()
  expect(await readFile(join(modules, ready, 'index.js'), 'utf8')).toBe('still installed')
  expect(await readFile(join(modules, missing, 'index.js'), 'utf8')).toBe('recovered')
})

it('recovers selected copies while leaving installation-owned and Node builtin names alone', async () => {
  const local = '@local/selected'
  const core = '@example/core'
  const { install, profile, preserve } = await setup({})
  const modules = join(profile, 'node_modules')
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'fixture-profile',
    dsh: { profile: { bundles: [local, core, 'fs'] } },
  }))
  await createPackage(join(modules, '.ignored', local), local, 'selected')
  await createPackage(join(modules, '.ignored', core), core, 'stale core')
  await createPackage(join(modules, '.ignored', 'fs'), 'fs', 'stale builtin')
  const appCore = join(install, 'node_modules', core, 'package.json')
  await mkdir(dirname(appCore), { recursive: true })
  await writeFile(appCore, JSON.stringify({ name: core, version: '1.0.0', exports: { './only': './only.js' } }))
  const run = await preserve(true)
  expect([...run.names]).toEqual([local])
  await run[Symbol.asyncDispose]()
  expect(await readFile(join(modules, local, 'index.js'), 'utf8')).toBe('selected')
  for (const name of [core, 'fs']) {
    await expect(readFile(join(modules, name, 'index.js'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  }
})

it('logs malformed startup candidates and continues recovering other packages', async () => {
  const invalid = 'wrong-manifest'
  const valid = '@local/recoverable'
  const { profile, preserve } = await setup({ [invalid]: false, [valid]: false })
  const modules = join(profile, 'node_modules')
  const wrong = join(modules, '.ignored', invalid)
  await createPackage(wrong, invalid, 'preserve the source')
  await writeFile(join(wrong, 'package.json'), 'invalid JSON')
  await createPackage(join(modules, '.ignored', valid), valid, 'recovered despite other candidate')
  const warnings: { name: string; error: unknown }[] = []
  const run = await preserve(true, (name, error) => { warnings.push({ name, error }) })
  await run[Symbol.asyncDispose]()
  expect(warnings.map(({ name }) => name)).toEqual([invalid])
  expect(warnings[0]?.error).toBeInstanceOf(SyntaxError)
  expect(await readFile(join(wrong, 'index.js'), 'utf8')).toBe('preserve the source')
  expect(await readFile(join(modules, valid, 'index.js'), 'utf8')).toBe('recovered despite other candidate')
})

it('leaves direct, locked transitive, and externally linked packages alone', async () => {
  const direct = 'direct-package'
  const transitive = '@scope/transitive'
  const linked = 'shared-linked'
  const { root, profile, preserve } = await setup(
    { [direct]: false, [transitive]: false, [linked]: false }, { [direct]: '1.0.0' },
  )
  const modules = join(profile, 'node_modules')
  const shared = join(root, linked)
  await createPackage(join(modules, direct), direct, 'direct')
  await createPackage(join(modules, transitive), transitive, 'transitive')
  await createPackage(shared, linked, 'outside profile')
  await symlink(shared, join(modules, linked), process.platform === 'win32' ? 'junction' : 'dir')
  await writeFile(join(profile, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\npackages:\n  "@scope/transitive@1.0.0": {}\n')
  const run = await preserve()
  expect([...run.names]).toEqual([])
  await run[Symbol.asyncDispose]()
  expect(await readFile(join(shared, 'index.js'), 'utf8')).toBe('outside profile')
})

it('leaves a newly managed or unreferenced name alone at settlement', async () => {
  const promoted = '@scope/now-managed'
  const removed = 'no-longer-referenced'
  const { profile, patch, preserve } = await setup({ [promoted]: false, [removed]: false })
  const modules = join(profile, 'node_modules')
  const moved = join(modules, '.ignored')
  await createPackage(join(moved, promoted), promoted, 'legacy')
  await createPackage(join(moved, removed), removed, 'legacy')
  const run = await preserve()
  expect(new Set(run.names)).toEqual(new Set([promoted, removed]))
  await writeFile(patch, JSON.stringify([{ insert: [{ id: 'retained', name: promoted }] }]))
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'fixture-profile', dependencies: { [promoted]: '1.0.0' } }))
  await run[Symbol.asyncDispose]()
  for (const name of [promoted, removed]) {
    await expect(readFile(join(modules, name, 'index.js'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(moved, name, 'index.js'), 'utf8')).toBe('legacy')
  }
})

it('fails before mutation when a referenced local package cannot be copied safely', async () => {
  const name = 'with-external-link'
  const { profile, preserve } = await setup({ [name]: false })
  const primary = join(profile, 'node_modules', name)
  await createPackage(primary, name, 'source remains')
  await symlink(profile, join(primary, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  const copy = preserve()
  await expect(copy).rejects.toThrow('local plugin contains an external symlink')
  await expect(copy).rejects.toMatchObject({ code: 'PLUGIN_MANAGER_UNSAFE_SOURCE' })
  expect(await readFile(join(primary, 'index.js'), 'utf8')).toBe('source remains')
})

it('stops before reconciliation when the referenced directory identifies another package', async () => {
  const name = 'configured-local'
  const { profile, preserve } = await setup({ [name]: false })
  const primary = join(profile, 'node_modules', name)
  await createPackage(primary, 'a-different-package', 'someone else')
  await expect(preserve()).rejects.toThrow('configured local plugin configured-local does not match')
  expect(await readFile(join(primary, 'index.js'), 'utf8')).toBe('someone else')
})

it('reuses one backup when repeated operations leave the same legacy directory in place', async () => {
  const name = 'existing-copy'
  const { profile, preserve } = await setup({ [name]: false })
  const primary = join(profile, 'node_modules', name)
  const archive = join(profile, '.plugin-manager', 'legacy-local-plugins', name)
  await createPackage(primary, name, 'current code')
  for (let attempt = 0; attempt < 3; attempt++) {
    await using run = await preserve()
    expect([...run.names]).toEqual([name])
  }
  expect((await readdir(archive)).filter(path => path.startsWith('copy-'))).toHaveLength(1)
  await writeFile(join(primary, 'index.js'), 'latest edits')
  const next = await preserve()
  await rm(primary, { recursive: true })
  await next[Symbol.asyncDispose]()
  expect(await readFile(join(primary, 'index.js'), 'utf8')).toBe('latest edits')
})
