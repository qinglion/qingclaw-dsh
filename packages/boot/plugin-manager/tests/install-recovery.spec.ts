/** Replay interrupted managed upgrades without touching installed projects or the network. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { initProfile, readProfileManifest } from '@deepseek-ai/dsh-app-boot'
import { expect, it, onTestFinished, vi } from 'vitest'
import { checkpointUpgrade, upgradeRecordPath } from '../src/install-recovery.ts'
import { recoverLocalProfilePlugins, runProfilePnpm } from '../src/operations.ts'

const failNextRename = vi.hoisted(() => new Set<string>())

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    rename: async (...[from, to]: Parameters<typeof fs.rename>) => {
      if (typeof to === 'string' && failNextRename.delete(to)) {
        expect(existsSync(to)).toBe(false)
        throw Object.assign(new Error('Cannot publish the restored package'), { code: 'EIO' })
      }
      return fs.rename(from, to)
    },
  }
})

const name = '@scope/publishing'
const archive = (version: string) => 'https://registry.example/@scope/publishing/-/publishing-' + version + '.tgz'

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'managed-upgrade-'))
  onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
  const dir = join(home, 'profile')
  const anchor = join(home, 'package.json')
  writeFileSync(anchor, '{}')
  initProfile(dir, [])
  const path = join(dir, 'node_modules', name)
  const manifest = join(dir, 'package.json')
  const lock = join(dir, 'pnpm-lock.yaml')
  const file = join(path, 'package.json')
  mkdirSync(path, { recursive: true })
  function install(version: string) {
    const specifier = archive(version)
    writeFileSync(manifest, JSON.stringify({ ...readProfileManifest('test', dir), dependencies: { [name]: specifier } }))
    writeFileSync(file, JSON.stringify({ name, version }))
    writeFileSync(join(path, 'code.js'), version)
    writeFileSync(lock, JSON.stringify({ importers: { '.': { dependencies: { [name]: { specifier, version } } } } }))
  }
  install('0.7.2')
  const files = new Map([manifest, lock].map(path => [path, readFileSync(path, 'utf8')]))
  async function interrupt() {
    await checkpointUpgrade(dir, { name, version: '0.7.3' }, files)
    install('0.7.3')
  }
  return { dir, home, anchor, path, file, manifest, lock, files, interrupt }
}

it('restores the locked package on Desktop startup after the previous Host exited during installation', async () => {
  const { dir, path, anchor, files, interrupt } = fixture()
  await interrupt()
  const run = join(dir, '.plugin-manager', 'run.json')
  writeFileSync(run, JSON.stringify({ pid: 2_000_000_000, grouped: false }))
  expect(await recoverLocalProfilePlugins(dir, anchor)).toEqual([])
  for (const [file, text] of files) expect(readFileSync(file, 'utf8')).toBe(text)
  expect(readFileSync(join(path, 'code.js'), 'utf8')).toBe('0.7.2')
  expect(existsSync(upgradeRecordPath(dir))).toBe(false)
  expect(existsSync(run)).toBe(false)
  expect(await recoverLocalProfilePlugins(dir, anchor)).toEqual([])
})

it('retries recovery when publishing the restored package fails after moving the interrupted copy', async () => {
  const { dir, path, anchor, files, interrupt } = fixture()
  await interrupt()
  const code = join(path, 'code.js')
  writeFileSync(code, 'incomplete upgrade')
  const marker = upgradeRecordPath(dir)
  const record = readFileSync(marker, 'utf8')
  failNextRename.add(path)
  onTestFinished(() => { failNextRename.delete(path) })

  await expect(recoverLocalProfilePlugins(dir, anchor)).rejects.toMatchObject({
    code: 'PLUGIN_MANAGER_RECOVERY_FAILED', cause: { code: 'EIO' },
  })
  expect(readFileSync(marker, 'utf8')).toBe(record)
  if (existsSync(path)) expect(readFileSync(code, 'utf8')).toBe('0.7.2')

  expect(await recoverLocalProfilePlugins(dir, anchor)).toEqual([])
  for (const [file, text] of files) expect(readFileSync(file, 'utf8')).toBe(text)
  expect(readProfileManifest('test', path).version).toBe('0.7.2')
  expect(readFileSync(code, 'utf8')).toBe('0.7.2')
  expect(existsSync(marker)).toBe(false)
  expect(await recoverLocalProfilePlugins(dir, anchor)).toEqual([])
})

it('never restores over a linked scope or discards a backup that still needs recovery', async () => {
  const { dir, path, home, anchor, interrupt } = fixture()
  await interrupt()
  const scope = join(dir, 'node_modules', '@scope')
  const moved = join(home, 'local')
  renameSync(scope, moved)
  symlinkSync(moved, scope, process.platform === 'win32' ? 'junction' : 'dir')
  await expect(recoverLocalProfilePlugins(dir, anchor)).rejects.toMatchObject({ code: 'PLUGIN_MANAGER_RECOVERY_FAILED' })
  expect(readFileSync(join(path, 'code.js'), 'utf8')).toBe('0.7.3')
  expect(existsSync(upgradeRecordPath(dir))).toBe(true)
})

it('retains a different version installed since an interruption', async () => {
  const { dir, anchor, file, interrupt } = fixture()
  await interrupt()
  const edited = JSON.stringify({ name, version: '0.8.0' })
  writeFileSync(file, edited)
  await expect(recoverLocalProfilePlugins(dir, anchor)).rejects.toMatchObject({ code: 'PLUGIN_MANAGER_RECOVERY_FAILED' })
  expect(readFileSync(file, 'utf8')).toBe(edited)
  expect(existsSync(upgradeRecordPath(dir))).toBe(true)
})

it('refuses to replay a forged path or overwrite independent changes to the profile', async () => {
  const { dir, anchor, path, manifest, interrupt } = fixture()
  await interrupt()
  const marker = upgradeRecordPath(dir)
  const record = readFileSync(marker, 'utf8')
  writeFileSync(marker, JSON.stringify({ ...JSON.parse(record), backup: '../../project' }))
  await expect(recoverLocalProfilePlugins(dir, anchor)).rejects.toMatchObject({ code: 'PLUGIN_MANAGER_RECOVERY_FAILED' })
  writeFileSync(marker, record)
  writeFileSync(manifest, JSON.stringify({ ...readProfileManifest('test', dir), user: 'independent edit' }))
  await expect(recoverLocalProfilePlugins(dir, anchor)).rejects.toMatchObject({ code: 'PLUGIN_MANAGER_RECOVERY_FAILED' })
  expect(readFileSync(manifest, 'utf8')).toContain('independent edit')
  expect(readFileSync(join(path, 'code.js'), 'utf8')).toBe('0.7.3')
})

const script = String.raw`
const fs = require('node:fs')
const old = 'node_modules/@scope/publishing/package.json'
function restore(version) {
  fs.writeFileSync(old, JSON.stringify({ name: '@scope/publishing', version, engines: { dsh: '999.0.0' } }))
}
if (process.argv[1] === 'install') {
  if (!process.argv.includes('--frozen-lockfile')) process.exit(10)
  if (process.env.MODE !== 'unrepaired') restore('0.7.2')
} else {
  fs.writeFileSync('started', fs.readFileSync(old))
  if (process.env.MODE === 'other') restore('0.7.4')
  fs.mkdirSync('node_modules/review', { recursive: true })
  fs.writeFileSync('node_modules/review/package.json', JSON.stringify({
    name: 'review', version: '0.3.7', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  fs.writeFileSync('node_modules/review/cordis.patch.yml', '[]')
  const profile = JSON.parse(fs.readFileSync('package.json'))
  profile.dependencies.review = '0.3.7'
  fs.writeFileSync('package.json', JSON.stringify(profile))
}
`

it.each(['recovered', 'legacy-url', 'unrepaired', 'other'])('checks pre-existing version drift before an unrelated upgrade (%s)', async (mode) => {
  const { dir, anchor, home, file, lock } = fixture()
  if (mode === 'legacy-url') {
    const specifier = archive('0.7.2')
    writeFileSync(lock, JSON.stringify({ importers: { '.': { dependencies: { [name]: { specifier, version: specifier } } } } }))
  }
  writeFileSync(file, JSON.stringify({ name, version: '0.7.3' }))
  const run = runProfilePnpm({ dir, cwd: home, profile: 'test', installAnchor: anchor },
    ['add', 'https://registry.example/review/-/review-0.3.7.tgz'], {
      execution: 'service', outputBytes: 8192, command: process.execPath, args: ['-e', script], env: { MODE: mode },
      expected: { name: 'review', version: '0.3.7' }, activateNewBundles: false,
    })
  if (mode === 'unrepaired') {
    await expect(run).rejects.toMatchObject({ code: 'PLUGIN_MANAGER_RECOVERY_FAILED' })
    expect(existsSync(join(dir, 'started'))).toBe(false)
    return
  }
  const result = await run
  expect(readFileSync(join(dir, 'started'), 'utf8')).toContain('0.7.2')
  if (mode === 'other') {
    expect(result).toMatchObject({ exitCode: 1, unmet: 'unexpected-package', incompatible: [{ name, version: '0.7.4' }] })
    return
  }
  expect(result.exitCode).toBe(0)
  expect(readFileSync(result.logPath, 'utf8')).toContain('profile startup denies it')
  expect(readProfileManifest('test', dir).dependencies?.review).toBe('0.3.7')
})

it('checks the saved pin when an interrupted upgrade started with an already inconsistent package', async () => {
  const { dir, anchor, file, interrupt } = fixture()
  writeFileSync(file, JSON.stringify({ name, version: '0.7.3' }))
  await interrupt()
  await expect(recoverLocalProfilePlugins(dir, anchor, {
    command: process.execPath, args: ['-e', 'process.exit(1)'],
  })).rejects.toMatchObject({ code: 'PLUGIN_MANAGER_RECOVERY_FAILED' })
  expect(existsSync(upgradeRecordPath(dir))).toBe(true)
  expect(await recoverLocalProfilePlugins(dir, anchor, { command: process.execPath, args: ['-e', script] })).toEqual([])
  expect(existsSync(upgradeRecordPath(dir))).toBe(false)
  expect(readProfileManifest('test', join(dir, 'node_modules', name)).version).toBe('0.7.2')
})

it('restores the original transitive dependency from the bundled pnpm store on restart', async () => {
  const home = mkdtempSync(join(tmpdir(), 'managed-upgrade-store-'))
  const server = createServer()
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    rmSync(home, { recursive: true, force: true })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No loopback address')
  const registry = 'http://127.0.0.1:' + String(address.port) + '/'
  const dir = join(home, 'profile')
  const anchor = join(home, 'package.json')
  writeFileSync(anchor, '{}')
  initProfile(dir, [])
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages: ["."]\nnodeLinker: hoisted\nstoreDir: '
    + JSON.stringify(join(home, 'store')) + '\nregistry: ' + registry + '\nfetchRetries: 0\n')
  const archives = new Map<string, Buffer>()
  mkdirSync(join(home, 'package'))
  for (const pkg of ['publishing', 'helper']) {
    const versions: Record<string, object> = {}
    for (const version of ['0.7.2', '0.7.3']) {
      const meta = { name: pkg, version, ...pkg === 'publishing' ? { dependencies: { helper: version } } : {} }
      writeFileSync(join(home, 'package', 'package.json'), JSON.stringify(meta))
      await execa('tar', ['-czf', 'fixture.tgz', 'package'], { cwd: home })
      const data = readFileSync(join(home, 'fixture.tgz'))
      const path = pkg + '/-/' + pkg + '-' + version + '.tgz'
      archives.set(path, data)
      const dist = { tarball: registry + path, integrity: 'sha512-' + createHash('sha512').update(data).digest('base64') }
      versions[version] = { ...meta, dist }
    }
    archives.set(pkg, Buffer.from(JSON.stringify({
      name: pkg, versions, 'dist-tags': { latest: '0.7.3' }, time: { '0.7.2': '2020-01-01', '0.7.3': '2020-01-02' },
    })))
  }
  const requests: string[] = []
  server.on('request', (request, response) => {
    const path = request.url?.slice(1) ?? ''
    requests.push(path)
    const data = archives.get(path)
    if (!data) { response.writeHead(404).end(); return }
    response.setHeader('Content-Type', path.endsWith('.tgz') ? 'application/octet-stream' : 'application/json')
    response.end(data)
  })
  const pnpm = fileURLToPath(new URL('../../../../apps/desktop/node_modules/pnpm/bin/pnpm.mjs', import.meta.url))
  const runtime = { command: process.execPath, args: ['--expose-internals', pnpm], env: { CI: 'true', HOME: home } }
  const add = (version: string) => execa(runtime.command, [...runtime.args, 'add', 'publishing@' + version, '--save-exact'],
    { cwd: dir, env: runtime.env })
  const version = (id: string) => readProfileManifest('test', join(dir, 'node_modules', id)).version
  await add('0.7.2')
  const files = new Map(['package.json', 'pnpm-lock.yaml'].map((file) => {
    const path = join(dir, file)
    return [path, readFileSync(path, 'utf8')]
  }))
  await checkpointUpgrade(dir, { name: 'publishing', version: '0.7.3' }, files)
  await add('0.7.3')
  expect(version('helper')).toBe('0.7.3')
  requests.length = 0
  expect(await recoverLocalProfilePlugins(dir, anchor, runtime)).toEqual([])
  expect(requests).toEqual([])
  expect(version('publishing')).toBe('0.7.2')
  expect(version('helper')).toBe('0.7.2')
  for (const [path, before] of files) expect(readFileSync(path, 'utf8')).toBe(before)
}, 30_000)
