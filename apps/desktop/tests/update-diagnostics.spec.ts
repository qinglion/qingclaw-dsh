import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { NsisUpdater } from 'electron-updater'
import { ClientDiagnostics } from '../src/client-diagnostics.ts'
import { UpdateDiagnostics } from '../src/update-diagnostics.ts'
import { WindowsVerification } from '../src/updates/electron-updater/windows-verification.ts'
import type { WindowsSignatureResult } from '../src/updates/electron-updater/windows-signature.ts'

const result = vi.hoisted(() => vi.fn<() => WindowsSignatureResult>())
vi.mock('../src/updates/electron-updater/windows-signature.ts', () => ({
  createWindowsSignatureVerifier: (record: (observation: WindowsSignatureResult) => void) => async () => {
    const observation = result()
    record(observation)
    if (observation.status !== 'valid') throw new Error('sensitive command and path')
    return null
  },
}))

const valid = { status: 'valid', authenticodeStatus: 0, spawned: true, timedOut: false, durationMs: 41, exitCode: 0 } as const
const installer = 'C:\\Users\\secret\\update.exe'

async function fixture(publisherName = 'CN=Example,O=Example,C=CN') {
  const root = await mkdtemp(join(tmpdir(), 'desktop-update-diagnostics-'))
  const history = new ClientDiagnostics(root, '1.0.0')
  const diagnostics = new UpdateDiagnostics(history)
  const updater = { configOnDisk: { value: Promise.resolve({ publisherName }) } } as object as NsisUpdater
  const windows = new WindowsVerification(updater, diagnostics)
  result.mockReset()
  onTestFinished(async () => {
    await history.flush()
    await rm(root, { recursive: true, force: true })
  })
  diagnostics.begin('check')
  diagnostics.end('1.1.0')
  diagnostics.begin('download', '1.1.0')
  return { root, history, diagnostics, updater, windows }
}

it.each([
  { status: 'command-failed', spawned: true, timedOut: false, exitCode: 1, durationMs: 17 },
  { status: 'timeout', spawned: true, timedOut: true, signal: 'SIGKILL', durationMs: 60003 },
  { status: 'invalid-signature', authenticodeStatus: 3, spawned: true, timedOut: false, exitCode: 0, durationMs: 110 },
  { status: 'signature-error', authenticodeStatus: 4, spawned: true, timedOut: false, exitCode: 0, durationMs: 30 },
] satisfies WindowsSignatureResult[])('retains the original $status after a cached retry and restart', async (observation) => {
  const f = await fixture()
  result.mockReturnValueOnce(observation).mockReturnValueOnce(valid)
  await f.windows.begin()
  await expect(f.updater.verifyUpdateCodeSignature(['publisher'], installer)).rejects.toThrow()
  const { diagnosticId } = f.diagnostics.fail(new Error('sensitive command and path'), 'download')
  f.diagnostics.begin('download', '1.1.0')
  await f.windows.begin()
  await f.windows.beforeStage([installer])
  f.diagnostics.begin('install', '1.1.0')
  await f.diagnostics.restarting()
  expect(result).toHaveBeenCalledTimes(2)
  const next = new ClientDiagnostics(f.root, '1.1.0')
  await next.resumeRestart()
  const reports = await next.reports()
  await next.flush()
  expect(reports).toHaveLength(2)
  const report = reports.find(item => item.id === diagnosticId)
  expect(report?.text).toContain('failurePhase=verify')
  expect(report?.text).toContain('signatureStatus=' + observation.status)
  expect(report?.text).toContain('timedOut=' + String(observation.timedOut))
  if (observation.authenticodeStatus !== undefined) expect(report?.text).toContain('authenticodeStatus=' + String(observation.authenticodeStatus))
  expect(report?.text).not.toMatch(/sensitive|secret|powershell/u)
  expect(reports.find(item => item.id !== diagnosticId)?.text).toContain('restart  succeeded')
})

it('distinguishes a staged publisher mismatch from the first successful signature check', async () => {
  const f = await fixture()
  result.mockReturnValueOnce(valid).mockReturnValueOnce({ ...valid, status: 'publisher-mismatch' })
  await f.windows.begin()
  await f.updater.verifyUpdateCodeSignature(['publisher'], installer)
  await f.windows.beforeStage([installer])
  expect(result).toHaveBeenCalledOnce()
  f.diagnostics.begin('inspect')
  await expect(f.updater.verifyUpdateCodeSignature(['publisher'], installer)).rejects.toThrow()
  f.diagnostics.fail(undefined, 'download')
  const [report] = await f.history.reports()
  expect(report?.text).toContain('failurePhase=reverify')
  expect(report?.text).toContain('verify  succeeded')
  expect(report?.text).toContain('signatureValid=true  publisherMatched=false')
})

it('stops before download if the installed publisher policy is empty', async () => {
  const f = await fixture(' ')
  await expect(f.windows.begin()).rejects.toMatchObject({ code: 'ERR_UPDATER_SIGNATURE_UNVERIFIABLE' })
  expect(result).not.toHaveBeenCalled()
})
