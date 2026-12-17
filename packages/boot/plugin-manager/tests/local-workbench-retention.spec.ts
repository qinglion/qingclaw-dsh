/** Keep user-authored profile plugins loadable through real hoisted pnpm operations and a cold boot. */
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { execa } from 'execa'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FiberState } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { boot, initProfile, loadProfileDirectory, readProfileManifest, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import Hmr from '@deepseek-ai/dsh-hmr'
import { expect, it, onTestFinished } from 'vitest'
import PluginManager from '../src/index.ts'

function writeBundle(dir: string, name: string, version: string, patch: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name, version, type: 'module', main: './plugin.mjs', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFileSync(join(dir, 'cordis.patch.yml'), patch)
  writeFileSync(join(dir, 'plugin.mjs'), 'export function apply() {}\n')
}

async function launch(dir: string, home: string) {
  const installAnchor = join(home, 'package.json')
  const profile: ProfileContext = {
    name: 'test', dir, cwd: home, home, installAnchor, patchPath: join(dir, 'cordis.patch.yml'),
    startedBundles: loadProfileDirectory('test', dir, installAnchor).layers.map(layer => layer.packageName),
    overlayPaths: [], telemetryDisabledEnv: undefined,
    packageManager: { command: process.execPath, env: {}, args: ['--expose-internals',
      fileURLToPath(new URL('../../../../apps/desktop/node_modules/pnpm/bin/pnpm.mjs', import.meta.url))] },
  }
  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (owner) => {
    owner.provide('profileContext', profile)
    owner.provide('appReady', { onReady(listener) { listener(); return () => {} } })
    owner.loader.builtins.manager = PluginManager
  })
  await ctx.plugin(Timer)
  await ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
  await ctx.hmr.runExclusive(async () => {})
  return ctx
}

it('preserves both anonymous local insertions when pnpm adds another package', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'workbench-anonymous-retention-')))
  const dir = join(home, 'profiles', 'test')
  const first = '@local/first-view'
  const second = '@local/second-view'
  const incoming = '@qinglion/official-package'
  const patch = JSON.stringify([{ insert: [{ name: first }, { name: second }] }])
  writeFileSync(join(home, 'package.json'), JSON.stringify({ name: 'desktop', dependencies: { core: '1.0.0' } }))
  writeBundle(join(home, 'node_modules', 'core'), 'core', '1.0.0', '[{"insert":[{"id":"manager","name":"cordis:manager"}]}]')
  initProfile(dir, ['core'])
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  writeFileSync(join(dir, 'cordis.patch.yml'), patch)
  writeFileSync(join(dir, '.npmrc'), 'offline=true\nstore-dir=' + join(home, 'store').replaceAll('\\', '/') + '\n')
  for (const name of [first, second]) {
    const installed = join(dir, 'node_modules', name)
    writeBundle(installed, name, '1.0.0', '[]')
    writeFileSync(join(installed, 'user-edits.txt'), name)
  }
  const incomingDir = join(home, 'catalog', 'new')
  writeBundle(incomingDir, incoming, '1.0.0', '[]')
  let ctx = await launch(dir, home)
  onTestFinished(async () => { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  const active = () => [...ctx.loader.entries()].filter(row => row.fiber?.state === FiberState.ACTIVE).map(row => row.options.name)
  expect(active()).toEqual(expect.arrayContaining([first, second]))

  const result = await ctx.pluginManager.installBundle(incomingDir, { expected: { name: incoming, version: '1.0.0' } })
  expect(result, JSON.stringify(result)).toMatchObject({ application: 'applied' })
  expect(active()).toEqual(expect.arrayContaining([first, second]))
  for (const name of [first, second]) {
    expect(readFileSync(join(dir, 'node_modules', name, 'user-edits.txt'), 'utf8')).toBe(name)
  }
  expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe(patch)

  await ctx.fiber.dispose()
  ctx = await launch(dir, home)
  expect(active()).toEqual(expect.arrayContaining([first, second]))
}, 90_000)

it.each(['copied', 'registered'])('keeps a %s workbench active across another bundle’s installation, replacement and restart', async (mode) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'workbench-retention-')))
  const dir = join(home, 'profiles', 'test')
  const name = '@local/dsh-lawyer-workbench'
  const project = join(home, 'projects', 'lawyer-workbench')
  const installed = join(dir, 'node_modules', name)
  const patch = JSON.stringify([{ insert: [{ id: 'lawyer-workbench', name }] }])
  writeFileSync(join(home, 'package.json'), JSON.stringify({ name: 'desktop', dependencies: { core: '1.0.0' } }))
  writeBundle(join(home, 'node_modules', 'core'), 'core', '1.0.0', '[{"insert":[{"id":"manager","name":"cordis:manager"}]}]')
  initProfile(dir, ['core'])
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  writeFileSync(join(dir, '.npmrc'), 'offline=true\nstore-dir=' + join(home, 'store').replaceAll('\\', '/') + '\n')
  writeBundle(project, name, '0.1.0', patch)
  if (mode === 'copied') {
    cpSync(project, installed, { recursive: true })
    writeFileSync(join(dir, 'cordis.patch.yml'), patch)
  }
  let ctx = await launch(dir, home)
  onTestFinished(async () => { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  const running = () => [...ctx.loader.entries()].find(row => row.options.id === 'lawyer-workbench')?.fiber?.state
  if (mode === 'registered') expect((await ctx.pluginManager.installBundle(project)).application).toBe('applied')
  expect(running()).toBe(FiberState.ACTIVE)
  const collision = join(home, 'catalog', 'collision')
  writeBundle(collision, name, '2.0.0', '[]')
  const original = readFileSync(join(installed, 'package.json'), 'utf8')
  const expected = { name, version: '2.0.0' }
  const rejected = await ctx.pluginManager.installBundleWithSource(collision, { expected }, { name, source: null })
  expect(rejected).toMatchObject({ application: 'failed', changed: false })
  expect(rejected.packageResult).toBeUndefined()
  expect((await ctx.pluginManager.removeBundle(name, 'https://npm.example/workbench-1.0.0.tgz')).application).toBe('failed')
  expect((await ctx.pluginManager.setBundleEnabled(name, false, 'https://npm.example/workbench-1.0.0.tgz')).application).toBe('failed')
  expect(readFileSync(join(installed, 'package.json'), 'utf8')).toBe(original)
  expect(running()).toBe(FiberState.ACTIVE)
  if (mode === 'copied') {
    const bare = '@qinglion/bare-bundle'
    const bareDir = join(dir, 'node_modules', bare)
    writeBundle(bareDir, bare, '0.1.0', '[]')
    writeBundle(collision, bare, '2.0.0', '[]')
    expect((await ctx.pluginManager.listBundles()).some(item => item.name === bare)).toBe(false)
    const result = await ctx.pluginManager.installBundleWithSource(collision, { expected: { ...expected, name: bare } },
      { name: bare, source: null })
    expect(result).toMatchObject({ application: 'failed', changed: false })
    expect(result.packageResult).toBeUndefined()
    expect(JSON.parse(readFileSync(join(bareDir, 'package.json'), 'utf8'))).toMatchObject({ version: '0.1.0' })
    writeFileSync(join(bareDir, 'local-only.txt'), 'unregistered project bytes')
    const replaced = await ctx.pluginManager.installBundleWithSource(collision, { expected: { ...expected, name: bare } },
      { name: bare, source: null, replaceLocal: true })
    expect(replaced, JSON.stringify(replaced)).toMatchObject({ application: 'applied' })
    const archive = join(dir, '.plugin-manager', 'replaced-local-plugins', bare)
    const copy = readFileSync(join(archive, 'current'), 'utf8').trim()
    expect(readFileSync(join(archive, copy, 'package', 'local-only.txt'), 'utf8')).toBe('unregistered project bytes')
    expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe(patch)
  }
  const other = '@qinglion/test-market-workbench'
  for (const version of ['1.0.0', '2.0.0']) {
    const bundle = join(home, 'catalog', version)
    writeBundle(bundle, other, version, '[]')
    const result = await ctx.pluginManager.installBundle(bundle, { expected: { name: other, version } })
    expect(result, JSON.stringify(result)).toMatchObject({ application: 'applied' })
    expect(running()).toBe(FiberState.ACTIVE)
    if (version === '1.0.0') {
      writeFileSync(join(installed, 'user-edits.txt'), 'local edits')
      expect((await ctx.pluginManager.removeBundle(other)).application).toBe('applied')
    }
  }
  await ctx.fiber.dispose()
  ctx = await launch(dir, home)
  expect(running()).toBe(FiberState.ACTIVE)
  expect(readFileSync(join(installed, 'user-edits.txt'), 'utf8')).toBe('local edits')
  expect(readFileSync(join(installed, 'plugin.mjs'))).toEqual(readFileSync(join(project, 'plugin.mjs')))
  if (mode === 'copied') expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe(patch)
}, 90_000)

it.each(['copied', 'registered'])('preserves the %s same-name source on a failed takeover and replaces only its raw row on success', async (mode) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'workbench-takeover-')))
  const dir = join(home, 'profiles', 'test')
  const name = '@qinglion/reserved-workbench'
  const old = join(home, 'projects', 'local-workbench')
  const incoming = join(home, 'catalog', 'official-workbench')
  const installed = join(dir, 'node_modules', name)
  const patchFile = join(dir, 'cordis.patch.yml')
  const oldRow = { id: 'local-workbench', name }
  const otherRow = { id: 'unrelated-row', name: './unrelated.mjs' }
  const initialPatch = JSON.stringify([{ insert: [oldRow, otherRow] }, { id: oldRow.id, disabled: false }])
  writeFileSync(join(home, 'package.json'), JSON.stringify({ name: 'desktop', dependencies: { core: '1.0.0' } }))
  writeBundle(join(home, 'node_modules', 'core'), 'core', '1.0.0', '[{"insert":[{"id":"manager","name":"cordis:manager"}]}]')
  initProfile(dir, ['core'])
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  writeFileSync(join(dir, 'unrelated.mjs'), 'export function apply() {}\n')
  writeFileSync(join(dir, '.npmrc'), 'offline=true\nstore-dir=' + join(home, 'store').replaceAll('\\', '/') + '\n')
  writeBundle(old, name, '1.0.0', JSON.stringify([{ insert: [oldRow] }]))
  writeFileSync(join(old, 'work.txt'), 'user-authored source')
  writeBundle(incoming, name, '2.0.0', JSON.stringify([{ insert: [{ id: 'official-workbench', name }] }]))
  if (mode === 'copied') cpSync(old, installed, { recursive: true })
  let ctx = await launch(dir, home)
  onTestFinished(async () => { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  if (mode === 'registered') expect((await ctx.pluginManager.installBundle(old)).application).toBe('applied')
  writeFileSync(join(installed, 'profile-edits.txt'), 'an edit kept only in the profile')
  writeFileSync(patchFile, initialPatch)
  const source = (await ctx.pluginManager.listBundles()).find(bundle => bundle.name === name)?.source ?? null
  const prior = { name, source, replaceLocal: true as const }

  const failed = await ctx.pluginManager.installBundleWithSource(incoming, { expected: { name, version: '3.0.0' } }, prior)
  expect(failed).toMatchObject({ application: 'failed', error: { code: 'unexpected-package' } })
  expect(readFileSync(patchFile, 'utf8')).toBe(initialPatch)
  expect(readFileSync(join(installed, 'profile-edits.txt'), 'utf8')).toBe('an edit kept only in the profile')
  expect(readFileSync(join(old, 'work.txt'), 'utf8')).toBe('user-authored source')
  if (mode === 'copied') {
    const archive = join(dir, '.plugin-manager', 'legacy-local-plugins', name)
    const copy = readFileSync(join(archive, 'current'), 'utf8').trim()
    expect(readFileSync(join(archive, copy, 'package', 'profile-edits.txt'), 'utf8')).toBe('an edit kept only in the profile')
  } else {
    expect(readFileSync(join(old, 'profile-edits.txt'), 'utf8')).toBe('an edit kept only in the profile')
  }

  const result = await ctx.pluginManager.installBundleWithSource(incoming, { expected: { name, version: '2.0.0' } }, prior)
  expect(['applied', 'restart-required'], JSON.stringify(result)).toContain(result.application)
  expect(readFileSync(join(old, 'work.txt'), 'utf8')).toBe('user-authored source')
  const retainedPatch = readFileSync(patchFile, 'utf8')
  expect(retainedPatch).toContain('unrelated-row')
  expect(retainedPatch).not.toContain('local-workbench')
  await ctx.fiber.dispose()
  ctx = await launch(dir, home)
  const active = [...ctx.loader.entries()].filter(row => row.fiber?.state === FiberState.ACTIVE)
  expect(active.some(row => row.options.id === 'official-workbench')).toBe(true)
  expect(active.some(row => row.options.id === 'local-workbench')).toBe(false)
}, 90_000)

it('fills the private pnpm store once for a batch, installing each exact archive without a second transfer', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'workbench-cache-')))
  const dir = join(home, 'profiles', 'test')
  const server = createServer()
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    rmSync(home, { recursive: true, force: true })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Loopback server unavailable')
  const registry = 'http://127.0.0.1:' + String(address.port) + '/'
  const token = 'synthetic-read-grant'
  const scope = '@workbench-test'
  const version = '1.0.0'
  const downloads: string[] = []
  const documents = new Map<string, Buffer>()
  const releases = ['first', 'second', 'third'].map(id => ({
    name: scope + '/' + id, version, archive: scope + '/' + id + '/-/' + id + '-' + version + '.tgz',
  }))
  for (const { name, archive } of releases) {
    writeBundle(join(home, 'package'), name, version, '[]')
    await execa('tar', ['-czf', 'package.tgz', 'package'], { cwd: home })
    const bytes = readFileSync(join(home, 'package.tgz'))
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
    const dist = { integrity, tarball: registry + archive }
    documents.set(name, Buffer.from(JSON.stringify({
      name, 'dist-tags': { latest: version }, versions: { [version]: { name, version, dist } },
      time: { [version]: '2021-01-01T00:00:00.000Z' },
    })))
    documents.set(archive, bytes)
  }
  server.on('request', (request, response) => {
    const path = decodeURIComponent((request.url ?? '').slice(1))
    const data = documents.get(path)
    if (!data || request.headers.authorization !== 'Bearer ' + token) { response.writeHead(403).end(); return }
    if (path.endsWith('.tgz') && request.method === 'GET') downloads.push(path)
    response.setHeader('Content-Type', path.endsWith('.tgz') ? 'application/octet-stream' : 'application/json')
    response.setHeader('Content-Length', data.length)
    response.end(data)
  })
  writeFileSync(join(home, 'package.json'), JSON.stringify({ name: 'desktop', dependencies: { core: '1.0.0' } }))
  writeBundle(join(home, 'node_modules', 'core'), 'core', version, '[{"insert":[{"id":"manager","name":"cordis:manager"}]}]')
  initProfile(dir, ['core'])
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages: ["."]\nnodeLinker: hoisted\nstoreDir: '
    + JSON.stringify(join(home, 'store')) + '\nfetchRetries: 0\n')
  const ctx = await launch(dir, home)
  try {
    ctx.provide('pluginRegistryAccess', { scope, registry, authorization: async () => ({ token, expiresAt: Date.now() + 60000 }) })
    for (const [index, { name, archive }] of releases.entries()) {
      const result = await ctx.pluginManager.installBundleWithSource(registry + archive, {
        registry, authToken: token, enabled: false, saveExact: true, expected: { name, version },
      }, { name, source: null, ...index === 0 ? { prefetch: releases.slice(1) } : {} })
      expect(result, JSON.stringify(result)).toMatchObject({ application: 'applied' })
      expect([...downloads].sort()).toEqual(releases.map(item => item.archive).sort())
      expect(readProfileManifest('dsh', dir).dependencies?.[name]).toBe(registry + archive)
      expect(readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8')).not.toContain(token)
    }
  } finally { await ctx.fiber.dispose() }
}, 60_000)
