import { promises as fs } from 'node:fs'
import { open, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { writeFileAtomic } from '../src/index.ts'

// Keep file writes and replacements real. Model the directory handle so both
// platform branches and each failure point work on every host.
const directory = vi.hoisted(() => ({
  sync: vi.fn(() => Promise.resolve()),
  close: vi.fn(() => Promise.resolve()),
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: vi.fn(() => Promise.resolve(directory)),
    rename: vi.fn(actual.rename),
    writeFile: vi.fn(actual.writeFile),
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

async function oldFile(): Promise<string> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-durable-'))
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10 }))
  const target = join(dir, 'target')
  await fs.writeFile(target, 'old')
  return target
}

async function expectOnlyTarget(target: string, value: string): Promise<void> {
  expect(await fs.readdir(dirname(target))).toEqual(['target'])
  expect(await fs.readFile(target, 'utf8')).toBe(value)
}

describe('writeFileAtomic durability', () => {
  it.each([
    ['linux', false],
    ['linux', true],
    ['win32', true],
  ] as const)('requests the expected flushes on %s with durability %s', async (platform, durable) => {
    const target = await oldFile()
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
    await writeFileAtomic(target, 'new', durable ? { mode: 0o600, durable } : { mode: 0o600 })

    expect(writeFile).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'new', expect.objectContaining({ flush: durable }))
    expect(writeFile).toHaveBeenCalledBefore(vi.mocked(rename))
    if (durable && platform !== 'win32') {
      expect(rename).toHaveBeenCalledBefore(vi.mocked(open))
      expect(open).toHaveBeenCalledExactlyOnceWith(dirname(target), 'r')
      expect(directory.sync).toHaveBeenCalledTimes(1)
      expect(directory.sync).toHaveBeenCalledBefore(directory.close)
      expect(directory.close).toHaveBeenCalledTimes(1)
    } else {
      expect(open).not.toHaveBeenCalled()
    }
    await expectOnlyTarget(target, 'new')
  })

  it.each(['linux', 'win32'] as const)('keeps the old target if the flushed write rejects on %s', async (platform) => {
    const target = await oldFile()
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
    const failure = new Error('injected temporary file flush failure')
    vi.mocked(writeFile).mockImplementationOnce(async (...args) => {
      await fs.writeFile(...args)
      throw failure
    })
    await expect(writeFileAtomic(target, 'new', { mode: 0o600, durable: true })).rejects.toBe(failure)
    expect(rename).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    await expectOnlyTarget(target, 'old')
  })

  it('skips directory sync when replacement fails after the flushed write', async () => {
    const target = await oldFile()
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    const failure = new Error('injected rename failure')
    vi.mocked(rename).mockRejectedValueOnce(failure)
    await expect(writeFileAtomic(target, 'new', { mode: 0o600, durable: true })).rejects.toBe(failure)
    expect(open).not.toHaveBeenCalled()
    await expectOnlyTarget(target, 'old')
  })

  it.each(['open', 'sync', 'close'] as const)('leaves the replacement visible if directory %s fails', async (step) => {
    const target = await oldFile()
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    const failure = new Error(`injected directory ${step} failure`)
    if (step === 'open') vi.mocked(open).mockRejectedValueOnce(failure)
    else directory[step].mockRejectedValueOnce(failure)

    await expect(writeFileAtomic(target, 'new', { mode: 0o600, durable: true })).rejects.toBe(failure)
    expect(rename).toHaveBeenCalledTimes(1)
    expect(directory.sync).toHaveBeenCalledTimes(step === 'open' ? 0 : 1)
    expect(directory.close).toHaveBeenCalledTimes(step === 'open' ? 0 : 1)
    await expectOnlyTarget(target, 'new')
  })
})
