import type { SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWindowsSignatureVerifier, type WindowsSignatureResult } from '../src/updates/electron-updater/windows-signature.ts'

class VerifierProcess extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly kill = vi.fn(() => true)

  finish(output: string, code = 0): void {
    this.emit('spawn')
    this.stdout.write(output)
    this.emit('close', code, null)
  }
}

const launch = vi.hoisted(() => vi.fn<(file: string, args: string[], options: SpawnOptions) => VerifierProcess>())
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: launch,
}))

// Synthetic public DER, with code-signing EKU and embedded commas in both CN and O.
const certificate = Buffer.from(
  'MIICFDCCAbugAwIBAgIUYJb4z8AUgledlxNXUybZd/j6Xu4wCgYIKoZIzj0EAwIwVzELMAkGA1UEBhMCQ04xIzAhBgNVBAoMGlFp'
  + 'bmdsaW9uIEV4YW1wbGUgQ28uLCBMdGQuMSMwIQYDVQQDDBpRaW5nbGlvbiBFeGFtcGxlIENvLiwgTHRkLjAeFw0yNjEyMjEwOTM5'
  + 'MTVaFw0yNzAxMjAwOTM5MTVaMFcxCzAJBgNVBAYTAkNOMSMwIQYDVQQKDBpRaW5nbGlvbiBFeGFtcGxlIENvLiwgTHRkLjEjMCEG'
  + 'A1UEAwwaUWluZ2xpb24gRXhhbXBsZSBDby4sIEx0ZC4wWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAATZAlP+VQhyQmJnj1rgG6R0'
  + 'SGF1hY/f3CpMMDYfaDFNQGqOcmmzkGcMzRnOgc2S4kVHxlBQIDPiG+RfNObXIx/Ro2UwYzAdBgNVHQ4EFgQUzeSxE2rg7UXDFBdr'
  + 'gmki2Cq893kwHwYDVR0jBBgwFoAUzeSxE2rg7UXDFBdrgmki2Cq893kwDAYDVR0TAQH/BAIwADATBgNVHSUEDDAKBggrBgEFBQcD'
  + 'AzAKBggqhkjOPQQDAgNHADBEAiAlNzTOT2WpQJ0a1zuUgSF/Jnd1q8SSYB1OAFPex6h6PQIgb+/hBYf5l0yVoPozD4pCVblK9ECT'
  + 'giHSApiHG6dUWqc=',
  'base64',
)
const publisher = 'CN=Qinglion\\20Example\\20Co.\\2c\\20Ltd.,O=Qinglion\\20Example\\20Co.\\2c\\20Ltd.,C=CN'
const path = "c:\\Users\\私密 🦁 O'Neil & $x [1]\\setup.exe"
const units = (value: string): number[] => Array.from({ length: value.length }, (_, i) => value.charCodeAt(i))
const valid = { Status: 0, SignatureType: 1, Path: units(path.replace('c:', 'C:')), Certificate: [...certificate] }
const invalid = 'ERR_UPDATER_INVALID_SIGNATURE'
const unverifiable = 'ERR_UPDATER_SIGNATURE_UNVERIFIABLE'

describe('Windows installer verification', () => {
  const record = vi.fn<(result: WindowsSignatureResult) => void>()
  const verify = createWindowsSignatureVerifier(record)
  let child: VerifierProcess

  beforeEach(() => {
    vi.stubEnv('SystemRoot', 'C:\\Windows')
    child = new VerifierProcess()
    launch.mockReset().mockReturnValue(child)
    record.mockReset()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('passes a Unicode path as literal data to a fixed system PowerShell command and matches a complete escaped DN', async () => {
    vi.stubEnv('PSModulePath', 'untrusted')
    vi.stubEnv('API_KEY', 'secret')
    const pending = verify(['another', publisher], path)
    child.finish(JSON.stringify(valid))
    await expect(pending).resolves.toBeNull()
    const [file, args, options] = launch.mock.calls[0]!
    expect(file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(options).toMatchObject({ shell: false, windowsHide: true, env: { QINGCLAW_UPDATE_FILE: path } })
    expect(options.env).not.toHaveProperty('PSModulePath')
    expect(options.env).not.toHaveProperty('API_KEY')
    expect(args.slice(0, -1)).toEqual(['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand'])
    const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le')
    expect(script).toContain('Get-AuthenticodeSignature -LiteralPath $env:QINGCLAW_UPDATE_FILE')
    expect(script).not.toContain(path)
    expect(script).not.toContain('OutputEncoding')
    expect(record).toHaveBeenCalledExactlyOnceWith({
      status: 'valid', authenticodeStatus: 0, spawned: true, timedOut: false, exitCode: 0, durationMs: expect.any(Number) as number,
    })
  })

  it.each([
    ['wrong common name', publisher.replace('CN=Qinglion', 'CN=Other')],
    ['wrong organization', publisher.replace('O=Qinglion', 'O=Other')],
    ['wrong country', publisher.replace('C=CN', 'C=US')],
    ['common name alone', 'Qinglion Example Co., Ltd.'],
    ['partial DN', 'C=CN'],
    ['no publisher', ''],
  ])('rejects an otherwise valid signature with %s', async (_label, name) => {
    const pending = verify([name], path)
    child.finish(JSON.stringify(valid))
    await expect(pending).rejects.toMatchObject({ code: invalid })
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'publisher-mismatch', authenticodeStatus: 0 }))
  })

  it.each([
    [1, 'signature-error'],
    [2, 'invalid-signature'],
    [3, 'invalid-signature'],
    [4, 'signature-error'],
    [5, 'signature-error'],
    [6, 'signature-error'],
  ] as const)('preserves documented Authenticode status %i without inferring a hash mismatch from a trust failure', async (value, status) => {
    const pending = verify([publisher], path)
    child.finish(JSON.stringify({ Status: value }))
    await expect(pending).rejects.toMatchObject({ code: status === 'invalid-signature' ? invalid : unverifiable })
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status, authenticodeStatus: value }))
  })

  it.each([undefined, null, '0', -1, 7, 0.25])('omits unsupported Authenticode values such as %s', async (value) => {
    const pending = verify([publisher], path)
    child.finish(JSON.stringify({ ...valid, Status: value }))
    await expect(pending).rejects.toMatchObject({ code: unverifiable })
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'invalid-output' }))
    expect(record.mock.calls[0]![0]).not.toHaveProperty('authenticodeStatus')
  })

  it.each([
    ['catalog signature', { SignatureType: 2 }, 'invalid-signature'],
    ['missing signature type', { SignatureType: null }, 'invalid-output'],
    ['wrong file', { Path: units(path + '.other') }, 'path-mismatch'],
    ['invalid path', { Path: [65_536] }, 'invalid-output'],
    ['missing certificate', { Certificate: null }, 'invalid-output'],
    ['non-byte data', { Certificate: [256] }, 'invalid-output'],
    ['invalid DER', { Certificate: [0, 1] }, 'invalid-output'],
    ['trailing data', { Certificate: [...certificate, 0] }, 'invalid-output'],
  ] as const)('fails closed for %s', async (_label, override, status) => {
    const pending = verify([publisher], path)
    child.finish(JSON.stringify({ ...valid, ...override }))
    await expect(pending).rejects.toMatchObject({ code: status === 'invalid-signature' ? invalid : unverifiable })
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status, spawned: true, timedOut: false }))
  })

  it.each([false, true])('rejects unreadable or oversized output, oversized=%s', async (oversized) => {
    const pending = verify([publisher], path)
    child.finish(oversized ? ' '.repeat(512 * 1024) + JSON.stringify(valid) : path)
    await expect(pending).rejects.toMatchObject({ code: unverifiable, message: 'Windows update verification failed (invalid-output)' })
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'invalid-output' }))
  })

  it('distinguishes an actual deadline from an early exit and ignores late successful output', async () => {
    vi.useFakeTimers()
    const pending = verify([publisher], path)
    child.emit('spawn')
    child.stdout.write(JSON.stringify(valid))
    await vi.advanceTimersByTimeAsync(59_999)
    expect(child.kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    child.emit('close', null, 'SIGKILL')
    await expect(pending).rejects.toMatchObject({ code: unverifiable })
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'timeout', spawned: true, timedOut: true, signal: 'SIGKILL',
    }))
  })

  it('fails at the deadline if the OS cannot close the verifier process', async () => {
    vi.useFakeTimers()
    child.kill.mockImplementationOnce(() => { throw Object.assign(new Error(path), { code: 'EPERM' }) })
    const pending = expect(verify([publisher], path)).rejects.toMatchObject({ code: unverifiable })
    child.emit('spawn')
    await vi.advanceTimersByTimeAsync(60_001)
    await pending
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'timeout', spawned: true, timedOut: true, errorCode: 'EPERM',
    }))
    child.emit('close', 0, null)
    expect(record).toHaveBeenCalledOnce()
  })

  it.each([
    [1, null, ''],
    [0, null, path],
    [null, 'SIGTERM', ''],
  ] as const)('records command failure, exit=%s signal=%s', async (code, signal, stderr) => {
    const pending = verify([publisher], path)
    child.emit('spawn')
    child.stdout.write(JSON.stringify(valid))
    child.stderr.write(stderr)
    child.emit('close', code, signal)
    await expect(pending).rejects.toMatchObject({ code: unverifiable, message: 'Windows update verification failed (command-failed)' })
    expect(record).toHaveBeenCalledExactlyOnceWith({
      status: 'command-failed', spawned: true, timedOut: false, durationMs: expect.any(Number) as number,
      ...(signal && { signal }), ...(code !== null && { exitCode: code }),
    })
  })

  it('keeps an OS launch error code without exposing command lines or paths', async () => {
    const pending = verify([publisher], path)
    child.emit('error', Object.assign(new Error(path), { code: 'EACCES' }))
    child.emit('close', -13, null)
    await expect(pending).rejects.toMatchObject({ code: unverifiable, message: 'Windows update verification failed (launch-failed)' })
    expect(record).toHaveBeenCalledExactlyOnceWith({
      status: 'launch-failed', spawned: false, timedOut: false, durationMs: expect.any(Number) as number, errorCode: 'EACCES',
    })
  })

  it('handles a synchronous launch failure without echoing arbitrary error codes', async () => {
    launch.mockImplementationOnce(() => { throw Object.assign(new Error(path), { code: path }) })
    await expect(verify([publisher], path)).rejects.toMatchObject({ code: unverifiable })
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'launch-failed', errorCode: 'UNKNOWN' }))
  })

  it('never falls back to PATH if Windows system directories are unavailable', async () => {
    vi.stubEnv('SystemRoot', undefined)
    vi.stubEnv('WINDIR', undefined)
    await expect(verify([publisher], path)).rejects.toMatchObject({ code: unverifiable })
    expect(launch).not.toHaveBeenCalled()
  })

  it('keeps the verification verdict if the diagnostic sink fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    record.mockImplementationOnce(() => { throw new Error(path) })
    const pending = verify([publisher], path)
    child.finish(JSON.stringify({ ...valid, Status: 2 }))
    await expect(pending).rejects.toMatchObject({ code: invalid })
    expect(warn).toHaveBeenCalledExactlyOnceWith('desktop update: could not record signature diagnostics')
  })
})
