/** Cold-start launcher preserves workspace paths without evaluating shell syntax. */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import sharp from 'sharp'
import { createDevelopmentAppIcon, developmentLauncher } from '../scripts/development-app.ts'

it('preserves the transparent Dock margins of the macOS source at every development icon size', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-development-app-icon-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const source = join(root, 'icon-macos.png')
  const bundle = join(root, 'QingClaw Dev.app')
  mkdirSync(join(bundle, 'Contents', 'Resources'), { recursive: true })
  await sharp({ create: { width: 824, height: 824, channels: 4, background: '#4BB6B0' } })
    .extend({ top: 100, bottom: 100, left: 100, right: 100, background: 'transparent' }).png().toFile(source)
  const calls: Array<{ executable: string; args: readonly string[] }> = []
  let insetSource: Buffer | undefined
  const icon = await createDevelopmentAppIcon(source, bundle, (executable, args) => {
    calls.push({ executable, args })
    if (executable === '/usr/bin/sips') insetSource = readFileSync(args[3]!)
    const output = executable === '/usr/bin/sips' ? args.at(-1) : args[3]
    if (output === undefined) throw new Error('icon command has no output')
    writeFileSync(output, executable === '/usr/bin/sips' ? 'png' : 'icns')
  })

  expect(icon).toBe('QingClaw.icns')
  expect(readFileSync(join(bundle, 'Contents', 'Resources', icon), 'utf8')).toBe('icns')
  const resizeCalls = calls.filter(call => call.executable === '/usr/bin/sips')
  expect(resizeCalls).toHaveLength(10)
  expect(resizeCalls.map(call => call.args[1])).toEqual(['16', '32', '32', '64', '128', '256', '256', '512', '512', '1024'])
  const { data, info } = await sharp(insetSource).raw().toBuffer({ resolveWithObject: true })
  expect([info.width, info.height, info.channels]).toEqual([1024, 1024, 4])
  const alpha = (x: number, y: number): number => data[(y * info.width + x) * info.channels + 3]!
  expect([alpha(99, 512), alpha(924, 512), alpha(512, 99), alpha(512, 924)]).toEqual([0, 0, 0, 0])
  expect([alpha(100, 512), alpha(923, 512), alpha(512, 100), alpha(512, 923)]).toEqual([255, 255, 255, 255])
  const iconutil = calls.at(-1)
  expect(iconutil?.executable).toBe('/usr/bin/iconutil')
  expect(iconutil?.args.slice(0, 4)).toEqual(['--convert', 'icns', '--output', join(bundle, 'Contents', 'Resources', icon)])
  expect(existsSync(dirname(iconutil!.args[4]!))).toBe(false)
})

it.skipIf(process.platform === 'win32')('passes literal workspace paths and cold-start settings to Electron', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-development-app-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const bundle = join(root, "Harness ' $(false).app")
  const binary = join(bundle, 'Contents', 'MacOS', 'Electron')
  mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(binary, '#!/bin/sh\nprintf "%s\\n" "$DSH_HOME" "$DSH_DESKTOP_DEV_APP" "$DSH_DESKTOP_OPEN_DEVTOOLS" "$DSH_DESKTOP_PRIMARY_RUNTIME_DIR" "$QINGCLAW_PLATFORM_ORIGIN" "$QINGCLAW_INFERENCE_ORIGIN" "$@"\n', { mode: 0o755 })
  const launcher = join(root, 'launcher')
  const home = join(root, "home ' $(false)")
  const primaryRuntime = join(root, "runtime ' $(false)")
  writeFileSync(launcher, developmentLauncher({ electron: binary, appRoot: root, directory: root,
    home, userData: join(root, 'browser data'), mainPort: 9229, rendererPort: 9222, hostPort: 9230, openDevtools: '0',
    primaryRuntime, platformOrigin: "https://beta.example.com/'$(false)", inferenceOrigin: 'https://api.example.com' }, bundle))
  const result = execFileSync('/bin/sh', [launcher, '--test-launch-argument'], { encoding: 'utf8' })
  expect(result.trimEnd().split('\n')).toEqual([home, '1', '0', primaryRuntime, "https://beta.example.com/'$(false)", 'https://api.example.com', '--inspect=127.0.0.1:9229',
    '--remote-debugging-port=9222', '--use-mock-keychain', `--user-data-dir=${join(root, 'browser data')}`, root, '--test-launch-argument'])
})
