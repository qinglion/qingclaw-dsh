/** Verify downloaded and staged Windows installers and report only bounded, non-identifying outcomes. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { spawn } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { win32 } from 'node:path'
import type { NsisUpdater } from 'electron-updater'

/** One check, measured through child close or the deadline. No paths, command text or certificate data. */
export interface WindowsSignatureResult {
  readonly status: 'valid' | 'invalid-signature' | 'signature-error' | 'publisher-mismatch' | 'path-mismatch'
    | 'launch-failed' | 'timeout' | 'command-failed' | 'invalid-output'
  readonly spawned: boolean
  readonly timedOut: boolean
  readonly durationMs: number
  readonly authenticodeStatus?: 0 | 1 | 2 | 3 | 4 | 5 | 6
  readonly exitCode?: number
  readonly signal?: NodeJS.Signals
  readonly errorCode?: string
}

type Status = WindowsSignatureResult['status']
type Verdict = Pick<WindowsSignatureResult, 'status' | 'authenticodeStatus'>
const VERIFY_TIMEOUT_MS = 60_000
const MAX_OUTPUT_BYTES = 512 * 1024
const CODE_SIGNING_EKU = '1.3.6.1.5.5.7.3.3'

// Integer arrays keep the response ASCII on every console code page without changing
// Console.OutputEncoding, which is unavailable in Constrained Language Mode.
const command = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security"
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility"
$env:PSModulePath = ''
$s = Get-AuthenticodeSignature -LiteralPath $env:QINGCLAW_UPDATE_FILE
if ($null -eq $s.Status) { exit 1 }
ConvertTo-Json -Compress -InputObject @{
  Status = [int]$s.Status
  SignatureType = [int]$s.SignatureType
  Path = [int[]][char[]]$s.Path
  Certificate = [int[]]$s.SignerCertificate.RawData
}
`, 'utf16le').toString('base64')

function verifierEnvironment(path: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { QINGCLAW_UPDATE_FILE: path }
  for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE',
    'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'SystemDrive']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return env
}

function numbers(value: unknown, maxValue: number): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.every(unit => Number.isInteger(unit) && unit >= 0 && unit <= maxValue)
}

function normalized(path: string): string {
  return win32.normalize(path).replace(/^[a-z]:/u, drive => drive.toUpperCase())
}

function evaluate(output: string, expected: string[], path: string): Verdict {
  let data: unknown
  try { data = JSON.parse(output) } catch {
    // The parser error can contain the raw response.
    return { status: 'invalid-output' }
  }
  if (typeof data !== 'object' || data === null || !('Status' in data)) return { status: 'invalid-output' }
  const authenticodeStatus = data.Status
  // System.Management.Automation.SignatureStatus. Preserve only documented values.
  switch (authenticodeStatus) {
    case 0: return { status: checkSigner(data, expected, path), authenticodeStatus }
    case 2: // NotSigned
    case 3: // HashMismatch
      return { status: 'invalid-signature', authenticodeStatus }
    case 1: // UnknownError
    case 4: // NotTrusted
    case 5: // NotSupportedFileFormat
    case 6: // Incompatible
      return { status: 'signature-error', authenticodeStatus }
    default: return { status: 'invalid-output' }
  }
}

function checkSigner(data: object, expected: string[], path: string): Status {
  try {
    // Only Authenticode (1) embeds this installer's own signer. A catalog entry is insufficient.
    if (!('SignatureType' in data) || !Number.isInteger(data.SignatureType)) return 'invalid-output'
    if (data.SignatureType !== 1) return 'invalid-signature'
    if (!('Path' in data) || !numbers(data.Path, 0xffff) || data.Path.length > 32_767) return 'invalid-output'
    if (!win32.isAbsolute(path) || normalized(String.fromCharCode(...data.Path)) !== normalized(path)) return 'path-mismatch'
    if (!('Certificate' in data) || !numbers(data.Certificate, 0xff)) return 'invalid-output'
    const raw = Buffer.from(data.Certificate)
    const certificate = new X509Certificate(raw)
    if (!certificate.raw.equals(raw)) return 'invalid-output'
    const usage = certificate.keyUsage
    if (certificate.ca || !Array.isArray(usage) || !usage.includes(CODE_SIGNING_EKU)) return 'invalid-signature'
    // Match the exact DN serialized by resolveWindowsUpdatePublisher in scripts/windows-sign.mjs.
    const { subject } = certificate.toLegacyObject()
    const parts: string[] = []
    for (const key of ['CN', 'O', 'C']) {
      const value = subject[key]
      if (typeof value !== 'string' || !value.trim()) return 'publisher-mismatch'
      const escaped = value.replace(/[\\",;+\x00-\x20]/gu,
        character => '\\' + character.charCodeAt(0).toString(16).padStart(2, '0'))
      parts.push(key + '=' + escaped)
    }
    return Array.isArray(expected) && expected.includes(parts.join(',')) ? 'valid' : 'publisher-mismatch'
  } catch {
    // Certificate parser failures may contain signer data.
    return 'invalid-output'
  }
}

function safeErrorCode(error: unknown): string {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string'
    && ['ENOENT', 'EPERM', 'EACCES', 'EINVAL', 'ENOMEM', 'EMFILE', 'ENFILE', 'EAGAIN'].includes(error.code)) return error.code
  return 'UNKNOWN'
}

async function check(publishers: string[], path: string): Promise<WindowsSignatureResult> {
  const started = performance.now()
  const duration = (): number => Math.round(performance.now() - started)
  const root = process.env.SystemRoot || process.env.WINDIR
  if (!root || !/^[a-zA-Z]:[\\/]/u.test(root)) {
    return { status: 'launch-failed', spawned: false, timedOut: false, durationMs: duration(), errorCode: 'ENOENT' }
  }
  const directory = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0')
  let child
  try {
    child = spawn(win32.join(directory, 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', command],
      { shell: false, windowsHide: true, cwd: directory, env: verifierEnvironment(path), stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    return { status: 'launch-failed', spawned: false, timedOut: false, durationMs: duration(), errorCode: safeErrorCode(error) }
  }
  return new Promise((resolve) => {
    let spawned = false
    let timedOut = false
    let errorCode: string | undefined
    let stderr = false
    let size = 0
    const chunks: Buffer[] = []
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch (error) { errorCode ??= safeErrorCode(error) }
      // Allow a close event to report the actual signal. A failed kill or a retained pipe
      // must not leave installation pending forever, even with apparently valid stdout.
      setImmediate(() => {
        resolve({ status: 'timeout', spawned, timedOut, durationMs: duration(), ...(errorCode && { errorCode }) })
      })
    }, VERIFY_TIMEOUT_MS)
    const failed = (error: Error): void => { errorCode ??= safeErrorCode(error) }
    child.once('spawn', () => { spawned = true })
    child.on('error', failed)
    child.stderr.on('error', failed)
    child.stdout.on('error', failed)
    child.stderr.on('data', () => { stderr = true })
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= MAX_OUTPUT_BYTES) chunks.push(chunk)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      let verdict: Verdict
      if (timedOut) verdict = { status: 'timeout' }
      else if (!spawned) verdict = { status: 'launch-failed' }
      else if (code !== 0 || signal || stderr || errorCode) verdict = { status: 'command-failed' }
      else if (size > MAX_OUTPUT_BYTES) verdict = { status: 'invalid-output' }
      else verdict = evaluate(Buffer.concat(chunks).toString('utf8'), publishers, path)
      resolve({
        ...verdict, spawned, timedOut, durationMs: duration(),
        ...(spawned && code !== null && { exitCode: code }),
        ...(signal && { signal }),
        ...(errorCode && { errorCode }),
      })
    })
  })
}

/**
 * Build the verifier used by both NSIS download and Windows background staging.
 * @param record - Receives one sanitized observation per completed check. Recording cannot change the verdict.
 * @returns A verifier which resolves null on positive verification and otherwise rejects with a safe updater code.
 */
export function createWindowsSignatureVerifier(record: (result: WindowsSignatureResult) => void): NsisUpdater['verifyUpdateCodeSignature'] {
  return async (publishers, path) => {
    const result = await check(publishers, path)
    const { status } = result
    try { record(result) } catch (_reportFailed) {
      console.warn('desktop update: could not record signature diagnostics')
    }
    if (status === 'valid') return null
    const invalid = status === 'invalid-signature' || status === 'publisher-mismatch'
    throw new HarnessError('Windows update verification failed (' + status + ')',
      invalid ? 'ERR_UPDATER_INVALID_SIGNATURE' : 'ERR_UPDATER_SIGNATURE_UNVERIFIABLE')
  }
}
