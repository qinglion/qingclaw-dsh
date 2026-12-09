import { execFile } from 'node:child_process'
import { mkdtemp, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect } from 'vitest'

/**
 * Match the Windows profile inheritance used by the real cache, even when CI redirects TEMP.
 * @param prefix - Name prefix for the unique fixture directory.
 * @returns the path to the directory the test owns.
 */
export function privateFixtureDirectory(prefix: string): Promise<string> {
  return mkdtemp(join(process.platform === 'win32' ? homedir() : tmpdir(), prefix))
}

/**
 * Check the stored file is private to the local account, including its inherited Windows DACL.
 * @param path - Path to the file the product wrote.
 */
export async function expectPrivateFile(path: string): Promise<void> {
  if (process.platform !== 'win32') {
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    return
  }

  const command = [
    "$ErrorActionPreference = 'Stop'",
    '$acl = Get-Acl -LiteralPath $env:DSH_TEST_PRIVATE_FILE',
    '$sid = [System.Security.Principal.SecurityIdentifier]',
    '$allow = @($acl.GetAccessRules($true, $true, $sid) | Where-Object AccessControlType -eq Allow | ForEach-Object { $_.IdentityReference.Value })',
    '@{ user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; owner = $acl.GetOwner($sid).Value; allow = $allow } | ConvertTo-Json -Compress',
  ].join('\n')
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...process.env, DSH_TEST_PRIVATE_FILE: path }, windowsHide: true,
  })
  const acl = JSON.parse(stdout) as { user: string; owner: string; allow: string[] }
  const trusted = [acl.user, 'S-1-5-18', 'S-1-5-32-544'] // this account, SYSTEM and local administrators
  expect(trusted).toContain(acl.owner)
  expect(acl.allow.length).toBeGreaterThan(0)
  expect(acl.allow.filter(sid => !trusted.includes(sid))).toEqual([])
}
