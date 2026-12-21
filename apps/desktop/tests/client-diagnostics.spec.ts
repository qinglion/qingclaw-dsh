import { link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ClientDiagnostics } from '../src/client-diagnostics.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, mkdir: vi.fn(actual.mkdir) }
})

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'desktop-client-diagnostics-'))
  const file = join(directory, 'client-diagnostics', 'history-v1.jsonl')
  const writers: ClientDiagnostics[] = []
  onTestFinished(async () => {
    for (const writer of writers) await writer.flush()
    await rm(directory, { recursive: true, force: true })
  })
  function open(version = '1.2.3') {
    const writer = new ClientDiagnostics(directory, version)
    writers.push(writer)
    return writer
  }
  return { directory, file, open }
}

it('keeps distinct attempts and the exact facts observed at verification, including false and zero values', async () => {
  const { file, open } = await fixture()
  const journal = open()
  const first = journal.start('update')
  journal.record(first, { phase: 'check', outcome: 'succeeded', targetVersion: '1.2.4' })
  journal.record(first, { phase: 'download', outcome: 'started' })
  journal.record(first, {
    phase: 'verify', outcome: 'failed', durationMs: 20100, spawned: true, timedOut: true, signatureStatus: 'timeout',
    error: Object.assign(new Error('secret C:\\Users\\secret\\installer.exe'), {
      code: 'ERR_UPDATER_SIGNATURE_UNVERIFIABLE', signal: 'SIGTERM', killed: true,
      cmd: 'powershell.exe -Command secret', stderr: 'https://example.org?secret', stdout: 'secret',
    }),
  })
  await journal.flush()
  const second = journal.start('update', '1.2.4')
  journal.record(second, {
    phase: 'verify', outcome: 'failed', error: { code: 1 }, spawned: true, timedOut: false, signatureStatus: 'command-failed',
  })
  const third = journal.start('update', '1.2.4')
  journal.record(third, {
    phase: 'reverify', outcome: 'failed', signatureStatus: 'publisher-mismatch', signatureValid: true,
    publisherMatched: false, exitCode: 0, errorCode: 'ERR_UPDATER_INVALID_SIGNATURE',
  })
  const fourth = journal.start('update', '1.2.4')
  journal.record(fourth, { phase: 'stage', outcome: 'succeeded', durationMs: 0 })
  expect(await journal.drain()).toBe(true)
  const reports = await journal.reports()
  expect(reports.map(report => report.id)).toEqual([fourth, third, second, first])
  expect(reports[0]?.failed).toBe(false)
  expect(reports[0]?.text).toContain('durationMs=0')
  expect(reports[1]?.text).toContain('errorCode=ERR_UPDATER_INVALID_SIGNATURE  exitCode=0')
  expect(reports[1]?.text).toContain('signatureStatus=publisher-mismatch  signatureValid=true  publisherMatched=false')
  expect(reports[2]?.text).toContain('exitCode=1  timedOut=false  signatureStatus=command-failed')
  expect(reports[3]).toMatchObject({ category: 'update', failed: true, version: '1.2.3', targetVersion: '1.2.4', phase: 'verify' })
  expect(reports[3]?.text).toMatch(/check  succeeded.*\r\n.*download  started.*\r\n.*verify  failed  durationMs=20100/u)
  expect(reports[3]?.text).toContain('errorCode=ERR_UPDATER_SIGNATURE_UNVERIFIABLE  spawned=true  signal=SIGTERM  killed=true  timedOut=true')
  expect(await readFile(file, 'utf8')).not.toMatch(/secret|powershell|https:|Users/u)
  expect(await open('1.2.4').reports()).toEqual(reports)
})

it('projects only known values from untrusted inputs and never infers a timeout from termination', async () => {
  const { file, open } = await fixture()
  const journal = open('1.2.3-secret')
  const id = journal.start('crash', 'https://secret.invalid')
  journal.record(id, {
    phase: 'renderer', outcome: 'failed', signal: 'secret', error: { code: 'secret', killed: true },
  })
  journal.record(id, { phase: 'main', outcome: 'failed', error: { get code() { throw new Error('secret') } } })
  await journal.flush()
  const [report] = await journal.reports()
  expect(report).toMatchObject({ version: 'unknown', targetVersion: 'unknown', failed: true })
  expect(report?.text).toContain('renderer  failed  errorCode=UNCLASSIFIED  killed=true')
  expect(report?.text).toContain('main  failed  errorCode=UNCLASSIFIED')
  expect(report?.text).not.toMatch(/secret|timedOut|timeout|signal=/u)
  expect(await readFile(file, 'utf8')).not.toContain('secret')
})

it('validates each line again on restart and repairs a partial append without importing unknown fields', async () => {
  const { file, open } = await fixture()
  const first = open()
  const id = first.start('plugin')
  await first.flush()
  const record = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
  const lines = [
    record,
    { ...record, phase: 'enable', outcome: 'failed', cmd: 'secret', errorCode: 'secret', signal: 'secret', version: 'secret' },
    { ...record, id: 'secret' },
    { ...record, phase: 'secret' },
    { ...record, outcome: 'secret' },
    { ...record, at: Date.now() + 60_000 },
  ]
  await writeFile(file, lines.map(line => JSON.stringify(line)).join('\n') + '\nmalformed\n{"secret":')
  const second = open()
  const current = second.start('startup')
  second.record(current, { phase: 'ready', outcome: 'succeeded' })
  const reports = await second.reports()
  expect(reports.map(report => report.id)).toEqual([current, id])
  expect(reports[1]?.text).toContain('History may be incomplete.')
  expect(reports[1]?.text).toContain('enable  failed  errorCode=UNCLASSIFIED')
  expect(JSON.stringify(reports)).not.toContain('secret')
  await second.flush()
  const data = await readFile(file, 'utf8')
  expect(data).not.toMatch(/secret|malformed/u)
  expect(data.trim().split('\n')).toHaveLength(4)
})

it.each([
  ['1.2.4', 'succeeded', false],
  ['1.2.3', 'failed', true],
] as const)('observes version %s exactly once after an installer handoff', async (version, outcome, failed) => {
  const { open } = await fixture()
  const initial = open()
  const id = initial.start('update', '1.2.4')
  initial.record(id, { phase: 'restart', outcome: 'started' })
  await initial.resumeRestart()
  await initial.flush()
  const next = open(version)
  next.start('startup')
  await next.resumeRestart()
  await next.resumeRestart()
  await next.flush()
  const reopened = open(version)
  await reopened.resumeRestart()
  const report = (await reopened.reports()).find(item => item.id === id)
  expect(report).toMatchObject({ failed, version: '1.2.3', targetVersion: '1.2.4' })
  expect(report?.text).toContain('restart  ' + outcome)
  expect(report?.text.match(/launchedVersion=[\d.]+/gu)).toEqual(['launchedVersion=' + version])
  expect(report?.text.includes('RESTART_VERSION_MISMATCH')).toBe(failed)
})

it('does not report an interrupted or cancelled install as a restart version mismatch', async () => {
  const { open } = await fixture()
  const initial = open()
  const id = initial.start('update', '1.2.4')
  initial.record(id, { phase: 'restart', outcome: 'started' })
  initial.record(id, { phase: 'restart', outcome: 'cancelled' })
  await initial.flush()
  const next = open()
  await next.resumeRestart()
  const reports = await next.reports()
  expect(reports[0]?.failed).toBe(false)
  expect(reports[0]?.text).not.toContain('launchedVersion')
})

it('expires seven-day-old records in memory, in storage and after another launch', async () => {
  const { file, open } = await fixture()
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => { vi.useRealTimers() })
  const first = open()
  const oldId = first.start('network')
  first.record(oldId, { phase: 'network', outcome: 'failed', errorCode: 'TRANSPORT' })
  await first.flush()
  const week = 7 * 24 * 60 * 60 * 1000
  vi.setSystemTime(Date.now() + week + 1)
  expect(await first.reports()).toEqual([])
  const id = first.start('ocr')
  first.record(id, { phase: 'ocr', outcome: 'failed', errorCode: 'TOOL_TIMEOUT' })
  await first.flush()
  expect(await readFile(file, 'utf8')).not.toContain(oldId)
  vi.setSystemTime(Date.now() + week + 1)
  const next = open()
  expect(await next.reports()).toEqual([])
  await next.flush()
  expect(await readFile(file, 'utf8')).toBe('')
})

it('rotates dense traffic below five MiB while keeping the latest observations', async () => {
  const { open, file } = await fixture()
  const writer = open()
  const old = writer.start('startup')
  await writer.flush()
  const id = writer.start('update', '1.2.4')
  for (let index = 0; index < 14000; index++) {
    writer.record(id, {
      phase: 'verify', outcome: 'failed', durationMs: index, errorCode: 'ERR_UPDATER_INVALID_SIGNATURE',
      spawned: true, timedOut: false, exitCode: 0, signatureStatus: 'publisher-mismatch', publisherMatched: false,
    })
  }
  await writer.flush()
  expect((await stat(file)).size).toBeLessThanOrEqual(5 * 1024 * 1024)
  const data = await readFile(file, 'utf8')
  expect(data).not.toContain(old)
  expect(data).toContain('"durationMs":13999')
  const reports = await open().reports()
  expect(reports).toHaveLength(1)
  expect(reports[0]?.text).toContain('durationMs=13999')
  expect(reports[0]?.text).toContain('History may be incomplete.')
})

it('preserves the latest report in memory if an append fails after an earlier write', async () => {
  const { file, open } = await fixture()
  const journal = open('0.3.0-rc.4.1')
  const id = journal.start('ocr')
  await journal.flush()
  await rm(file)
  await mkdir(file)
  journal.record(id, { phase: 'ocr', outcome: 'failed', durationMs: 248, errorCode: 'TOOL_TIMEOUT' })
  expect(await journal.drain()).toBe(false)
  const [report] = await journal.reports()
  expect(report?.version).toBe('0.3.0-rc.4.1')
  expect(report?.text).toContain('History may be incomplete.')
  expect(report?.text).toContain('ocr  failed  durationMs=248  errorCode=TOOL_TIMEOUT')
})

it('refuses to read or append to a history linked to another file', async () => {
  const { directory, file, open } = await fixture()
  await mkdir(dirname(file))
  const other = join(directory, 'unrelated.txt')
  await writeFile(other, 'secret')
  await link(other, file)
  const journal = open()
  const id = journal.start('startup')
  journal.record(id, { phase: 'web-boot', outcome: 'failed', error: { code: 'EACCES' } })
  expect(await journal.drain()).toBe(false)
  const reports = await journal.reports()
  expect(reports).toHaveLength(1)
  expect(reports[0]?.text).toContain('History may be incomplete.')
  expect(reports[0]?.text).toContain('errorCode=EACCES')
  expect(reports[0]?.text).not.toContain('secret')
  expect(await readFile(other, 'utf8')).toBe('secret')
})

it('bounds shutdown time even when storage does not respond', async () => {
  const { open } = await fixture()
  const release = Promise.withResolvers<undefined>()
  vi.mocked(mkdir).mockImplementationOnce(async () => release.promise)
  const journal = open()
  try {
    journal.start('startup')
    await expect(journal.drain(5)).resolves.toBe(false)
  } finally {
    release.resolve(undefined)
  }
})

it('previews only the last 30 failure summaries, including retained failures after restart', async () => {
  const { open } = await fixture()
  const journal = open()
  for (let i = 0; i < 32; i++) {
    const id = journal.start('update', '1.2.4')
    journal.record(id, { phase: 'verify', outcome: 'failed', error: { code: 'EACCES', message: 'private path' },
      exitCode: i, durationMs: 100.6, signal: 'SIGTERM', signatureStatus: 'publisher-mismatch' })
  }
  const last = journal.start('ocr')
  journal.record(last, { phase: 'ocr', outcome: 'succeeded' })
  const preview = await journal.feedbackSnapshot()
  expect(preview.events.map(event => event.exit_code)).toEqual(Array.from({ length: 30 }, (_, i) => i + 2))
  const first = preview.events[0]!
  expect(first.at).toBeGreaterThan(0)
  expect(first.operation_id).toBeTruthy()
  expect(first).toEqual({
    at: first.at, category: 'update', phase: 'verify', outcome: 'failed', version: '1.2.3',
    operation_id: first.operation_id, error_code: 'EACCES', exit_code: 2, target_version: '1.2.4', duration_ms: 101,
  })
  await journal.flush()
  expect(await open('1.2.4').feedbackSnapshot()).toEqual({ ...preview, version: '1.2.4' })
})
