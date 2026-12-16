/** Package terminal launch scripts that reuse the installed Electron runtime. */

import { chmodSync, copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Copy the platform launcher into the application's public command directory.
 * @param destination - Physical runtime/cli directory prepared for the application.
 * @param platform - Target Desktop operating system.
 */
export function prepareDesktopCli(destination: string, platform: 'darwin' | 'win32' | 'linux'): void {
  mkdirSync(join(destination, 'bin'), { recursive: true })
  if (platform === 'win32') {
    copyFileSync(join(import.meta.dirname, '..', 'cli', 'windows-launcher.cjs'), join(destination, 'windows-launcher.cjs'))
  }
  for (const name of platform === 'win32' ? ['qingclaw.cmd', 'dsh.cmd'] : ['qingclaw', 'dsh']) {
    const command = join(destination, 'bin', name)
    copyFileSync(join(import.meta.dirname, '..', 'cli', name), command)
    if (platform !== 'win32') chmodSync(command, 0o755)
  }
}
