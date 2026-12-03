/** macOS development bundle that loads the current workspace through Electron. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import sharp from 'sharp'
import { QINGCLAW_DISTRIBUTION } from '../../../distribution/qingclaw.mjs'

const DEVELOPMENT_APP_ICON = `${QINGCLAW_DISTRIBUTION.shortName}.icns`
const DEVELOPMENT_ICON_INSET = 100

type IconCommand = (executable: string, args: readonly string[]) => void

function runIconCommand(executable: string, args: readonly string[]): void {
  execFileSync(executable, [...args], { stdio: 'pipe' })
}

/**
 * Render the branded PNG into the multi-resolution icon used by Finder and Launch Services.
 * @param source - 1024 px product icon checked into Desktop resources.
 * @param bundle - Generated development application bundle.
 * @param run - Command runner overridden by unit tests.
 * @returns icon filename written beneath Contents/Resources, with transparent Dock margins.
 */
export async function createDevelopmentAppIcon(source: string, bundle: string, run: IconCommand = runIconCommand): Promise<string> {
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-development-icon-'))
  try {
    const iconset = join(scratch, `${QINGCLAW_DISTRIBUTION.shortName}.iconset`)
    mkdirSync(iconset)
    const insetSource = join(scratch, 'icon.png')
    await sharp(source)
      .resize(1024 - DEVELOPMENT_ICON_INSET * 2, 1024 - DEVELOPMENT_ICON_INSET * 2)
      .extend({ top: DEVELOPMENT_ICON_INSET, bottom: DEVELOPMENT_ICON_INSET,
        left: DEVELOPMENT_ICON_INSET, right: DEVELOPMENT_ICON_INSET, background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png().toFile(insetSource)
    for (const points of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const pixels = points * scale
        const suffix = scale === 2 ? '@2x' : ''
        run('/usr/bin/sips', ['-z', String(pixels), String(pixels), insetSource, '--out',
          join(iconset, `icon_${String(points)}x${String(points)}${suffix}.png`)])
      }
    }
    run('/usr/bin/iconutil', ['--convert', 'icns', '--output',
      join(bundle, 'Contents', 'Resources', DEVELOPMENT_APP_ICON), iconset])
    return DEVELOPMENT_APP_ICON
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** Workspace and runtime settings captured for Launch Services cold starts. */
export interface DevelopmentAppOptions {
  readonly electron: string
  readonly appRoot: string
  readonly directory: string
  readonly home: string
  readonly userData: string
  readonly primaryRuntime: string
  readonly mainPort: number
  readonly rendererPort: number
  readonly hostPort: number
  readonly openDevtools: string
  readonly platformOrigin?: string
  readonly inferenceOrigin?: string
}

function quote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'` }

/**
 * Prepare and register a disposable .app without changing the installed Electron package.
 * @param options - Current workspace, Electron binary, and private development locations.
 * @returns executable used by the supported desktop development launcher.
 */
export async function prepareDevelopmentApp(options: DevelopmentAppOptions): Promise<string> {
  const source = dirname(dirname(dirname(options.electron)))
  const bundle = join(options.directory, `${QINGCLAW_DISTRIBUTION.shortName} Dev.app`)
  const executableName = `${QINGCLAW_DISTRIBUTION.shortName}Dev`
  const executable = join(bundle, 'Contents', 'MacOS', executableName)
  const stamp = join(bundle, 'Contents', 'Resources', 'dsh-development.json')
  const iconSource = join(options.appRoot, 'resources', 'icon-macos.png')
  const launcher = developmentLauncher(options, bundle)
  const identity = JSON.stringify({ ...options, launcher,
    iconInset: DEVELOPMENT_ICON_INSET,
    icon: createHash('sha256').update(readFileSync(iconSource)).digest('hex'),
    plist: readFileSync(join(source, 'Contents', 'Info.plist'), 'utf8') })
  if (!existsSync(stamp) || readFileSync(stamp, 'utf8') !== identity) {
    rmSync(bundle, { recursive: true, force: true })
    execFileSync('/usr/bin/ditto', [source, bundle])
    const plist = join(bundle, 'Contents', 'Info.plist')
    const values = {
      CFBundleIdentifier: `${QINGCLAW_DISTRIBUTION.desktop.appId}.dev.${createHash('sha256').update(options.appRoot).digest('hex').slice(0, 12)}`,
      CFBundleName: `${QINGCLAW_DISTRIBUTION.shortName} Dev`,
      CFBundleDisplayName: `${QINGCLAW_DISTRIBUTION.shortName} Dev`,
      CFBundleExecutable: executableName,
      CFBundleIconFile: await createDevelopmentAppIcon(iconSource, bundle),
      CFBundleURLTypes: [{
        CFBundleURLName: QINGCLAW_DISTRIBUTION.desktop.protocolName,
        CFBundleURLSchemes: [QINGCLAW_DISTRIBUTION.desktop.protocol],
        CFBundleTypeRole: 'Viewer',
      }],
    }
    for (const [key, value] of Object.entries(values)) {
      execFileSync('/usr/bin/plutil', ['-replace', key, '-json', JSON.stringify(value), plist])
    }
    writeFileSync(executable, launcher, { mode: 0o755 })
    writeFileSync(stamp, identity, { mode: 0o600 })
    execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', bundle], { stdio: 'pipe' })
  }
  execFileSync('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', bundle])
  return executable
}

/**
 * Create the development executable used by both the CLI and Launch Services.
 * @param options - Persisted development locations and debugging settings.
 * @param bundle - Generated application bundle.
 * @returns shell program with literal arguments and environment values.
 */
export function developmentLauncher(options: DevelopmentAppOptions, bundle: string): string {
  const environment = {
    DSH_HOME: options.home,
    DSH_DESKTOP_DEV_APP: '1',
    DSH_DESKTOP_HOST_INSPECT_PORT: String(options.hostPort),
    DSH_DESKTOP_OPEN_DEVTOOLS: options.openDevtools,
    DSH_DESKTOP_PRIMARY_RUNTIME_DIR: options.primaryRuntime,
    ELECTRON_ENABLE_LOGGING: '1',
    ...(options.platformOrigin ? { QINGCLAW_PLATFORM_ORIGIN: options.platformOrigin } : {}),
    ...(options.inferenceOrigin ? { QINGCLAW_INFERENCE_ORIGIN: options.inferenceOrigin } : {}),
  }
  const args = [
    join(bundle, 'Contents', 'MacOS', 'Electron'),
    `--inspect=127.0.0.1:${String(options.mainPort)}`,
    `--remote-debugging-port=${String(options.rendererPort)}`,
    // The bundle is ad-hoc signed under a per-checkout identifier, so macOS asks for the
    // Keychain password again whenever the bundle is regenerated; dev state uses a mock key.
    '--use-mock-keychain',
    `--user-data-dir=${options.userData}`,
    options.appRoot,
  ]
  return [
    '#!/bin/sh',
    ...Object.entries(environment).map(([key, value]) => `export ${key}=${quote(value)}`),
    `cd ${quote(options.appRoot)}`,
    `exec ${args.map(quote).join(' ')} "$@"`,
    '',
  ].join('\n')
}
