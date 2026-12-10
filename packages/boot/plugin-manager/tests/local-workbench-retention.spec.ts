/** Keep user-authored profile plugins loadable through real hoisted pnpm operations and a cold boot. */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FiberState } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { boot, initProfile, loadProfileDirectory, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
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
