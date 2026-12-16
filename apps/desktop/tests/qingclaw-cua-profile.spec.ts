/** Computer Use migration in QingClaw's desktop composition and private Host overlay. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { composeEntries, loadOverlayPatches, loadProfileDirectory, readProfileManifest } from '@deepseek-ai/dsh-app-boot'
import { expect, it, onTestFinished } from 'vitest'
import { createPluginProfile } from '../src/project-manager.ts'

const retired = '@deepseek-ai/dsh-cua-bundle'
const anchor = fileURLToPath(new URL('../../cli/package.json', import.meta.url))
const host = fileURLToPath(new URL('../../desktop-host/', import.meta.url))

it.each([
  { scenario: 'fresh', installed: false, selected: false, enabled: false },
  { scenario: 'installed but inactive', installed: true, selected: false, enabled: false },
  { scenario: 'selected', installed: true, selected: true, enabled: true },
  { scenario: 'selected with an explicit opt-out', installed: true, selected: true, enabled: false },
])('preserves Computer Use preferences across repeated Desktop launches ($scenario)', ({ installed, selected, enabled }) => {
  const home = mkdtempSync(join(tmpdir(), 'qingclaw-cua-'))
  onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
  const dir = join(home, 'profiles', 'desktop')
  createPluginProfile(dir)
  const scope = join(dir, 'node_modules', '@deepseek-ai')
  mkdirSync(scope, { recursive: true })
  symlinkSync(host, join(scope, 'dsh-desktop-host'), process.platform === 'win32' ? 'junction' : 'dir')
  const initial = readProfileManifest('dsh', dir)
  const bundles = initial.dsh!.profile!.bundles!
  if (installed) {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      ...initial,
      dsh: { profile: { bundles: selected ? [...bundles, retired] : bundles } },
      dependencies: { ...initial.dependencies, [retired]: '0.2.3-alpha.4', 'local-plugin': '1.0.0' },
    }))
  }
  const patch = join(dir, 'cordis.patch.yml')
  writeFileSync(patch, '- id: ui-cua\n  config: ' + (selected && !enabled
    ? '{blockPreview: true, enabled: false}' : '{blockPreview: true}') + '\n')
  const lock = join(dir, 'pnpm-lock.yaml')
  writeFileSync(lock, 'lockfileVersion: "9.0"\n')

  for (let launch = 0; launch < 2; launch++) {
    createPluginProfile(dir)
    const profile = loadProfileDirectory('dsh desktop', dir, anchor)
    expect(profile.skippedBundles).toEqual([])
    const distribution = profile.layers.find(layer => layer.packageName === '@deepseek-ai/dsh-qingclaw-bundle')!
    const rows = composeEntries([
      ...profile.layers.map(layer => layer.patches), profile.patches,
      loadOverlayPatches('dsh desktop', join(distribution.packageDir, 'desktop.patch.yml')),
    ])
    const controls = rows.filter(row => row.id === 'ui-cua')
    expect(controls).toHaveLength(1)
    expect(controls[0]).toMatchObject({ name: '@deepseek-ai/dsh-cua', config: { blockPreview: true } })
    expect(controls[0]?.config).toEqual(selected ? { blockPreview: true, enabled } : { blockPreview: true })
    expect(rows.filter(row => row.id === 'cua-runtime')).toHaveLength(1)
    expect(rows.find(row => row.id === 'remote-config')?.disabled).toBe(true)
    expect(rows.find(row => row.id === 'ui-plugin-manager')?.config).toMatchObject({ showOfficialEntry: false })
    const saved = readProfileManifest('dsh', dir)
    expect(saved.dsh?.profile?.bundles).toEqual(bundles)
    if (installed) expect(saved.dependencies).toEqual({ ...initial.dependencies, 'local-plugin': '1.0.0' })
    expect(readFileSync(lock, 'utf8')).toBe('lockfileVersion: "9.0"\n')
  }
})
