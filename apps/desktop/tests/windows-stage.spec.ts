/** Tests the packaged installer protocol without executing downloaded code. */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AppUpdater } from 'electron-updater'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { prepareWindowsStage } from '../src/updates/electron-updater/windows-stage.ts'

const launch = vi.hoisted(() => vi.fn<(...args: object[]) => EventEmitter>())
vi.mock('node:worker_threads', () => ({ Worker: function Worker(...args: object[]) { return launch(...args) } }))

const directories: string[] = []
afterEach(async () => {
  launch.mockReset()
  await Promise.all(directories.splice(0).map(path => rm(path, { force: true, recursive: true })))
})

async function fixture(contents = 'DSHStageProtocol\0dsh-stage-stdio-v1\0') {
  const dir = await mkdtemp(join(tmpdir(), 'windows-update-'))
  directories.push(dir)
  const path = join(dir, 'test installer.exe')
  const bytes = Buffer.from(contents, 'utf16le')
  await writeFile(path, bytes)
  const sha512 = createHash('sha512').update(bytes).digest('base64')
  const config = { publisherName: ['Publisher'] }
  const target = { sha512, isAdminRightsRequired: false }
  const verify = vi.fn(async (): Promise<string | null> => null)
  const updater = {
    configOnDisk: { value: Promise.resolve(config) },
    downloadedUpdateHelper: { file: path, downloadedFileInfo: target },
    verifyUpdateCodeSignature: verify,
  } as object as AppUpdater
  const info = { version: '1.2.3', releaseDate: '', files: [{ url: 'installer.exe', sha512 }], path, sha512 }
  const child = Object.assign(new EventEmitter(), {
    postMessage: vi.fn(), unref: vi.fn(),
  })
  const controller = new AbortController()
  const started = Promise.withResolvers<undefined>()
  launch.mockImplementation(() => { started.resolve(undefined); return child })
  const run = () => prepareWindowsStage(updater, [path], info, controller.signal)
  return { config, target, verify, path, info, dir, child, controller, started: started.promise, run }
}

describe('Windows installer preparation', () => {
  it('leaves an older installer in the cache until restart', async () => {
    const f = await fixture('older installer without a version resource')
    expect(await f.run()).toBeUndefined()
    expect(launch).not.toHaveBeenCalled()
  })

  it.each(['publisher', 'elevation'])('omits background launch for unsupported %s settings', async (kind) => {
    const f = await fixture()
    if (kind === 'publisher') f.config.publisherName = []
    else f.target.isAdminRightsRequired = true
    expect(await f.run()).toBeUndefined()
    expect(launch).not.toHaveBeenCalled()
  })

  it.each(['feed', 'file', 'signature'])('rejects a cached package with a mismatched %s before launch', async (kind) => {
    const f = await fixture()
    if (kind === 'feed') f.info.files = []
    if (kind === 'file') await writeFile(f.path, 'changed', { flag: 'a' })
    if (kind === 'signature') f.verify.mockResolvedValueOnce('untrusted')
    await expect(f.run()).rejects.toThrow(/checksum|publisher/u)
    expect(launch).not.toHaveBeenCalled()
  })

  it('honors cancellation during signature verification', async () => {
    const f = await fixture()
    f.verify.mockImplementationOnce(async () => { f.controller.abort(); return null })
    await expect(f.run()).rejects.toMatchObject({ name: 'AbortError' })
    expect(launch).not.toHaveBeenCalled()
  })

  it('keeps the same installer through commit and detaches only on acknowledgement', async () => {
    const f = await fixture()
    const preparing = f.run()
    await f.started
    expect(f.verify).toHaveBeenCalledExactlyOnceWith(['Publisher'], f.path)
    expect(launch).toHaveBeenCalledExactlyOnceWith(expect.any(URL), { workerData: f.path })
    const { postMessage, unref } = f.child
    f.child.emit('message', 'R')
    const stage = await preparing
    if (!stage) throw new Error('Missing prepared stage')
    expect(postMessage).not.toHaveBeenCalled()
    const committing = stage.commit()
    expect(stage.commit()).toBe(committing)
    expect(postMessage).toHaveBeenCalledExactlyOnceWith('commit')
    expect(unref).not.toHaveBeenCalled()
    f.child.emit('message', 'K')
    await committing
    expect(unref).toHaveBeenCalledOnce()
    expect(launch).toHaveBeenCalledOnce()
  })

  it('waits for cleanup on ordinary exit and sends no commit', async () => {
    const f = await fixture()
    const preparing = f.run()
    await f.started
    f.child.emit('message', 'R')
    const stage = await preparing
    f.controller.abort()
    expect(f.child.postMessage).toHaveBeenCalledExactlyOnceWith('cancel')
    f.child.emit('exit', 2)
    expect((await stage?.closed)?.message).toContain('cancelled')
  })

  it('rejects an unrequested acknowledgement', async () => {
    const f = await fixture()
    const preparing = f.run()
    await f.started
    f.child.emit('message', 'K')
    f.child.emit('exit', 2)
    await expect(preparing).rejects.toThrow('unexpected installer reply')
    expect(f.child.unref).not.toHaveBeenCalled()
  })

  it('rejects a lost handoff without starting a second installer', async () => {
    const f = await fixture()
    const preparing = f.run()
    await f.started
    f.child.emit('message', 'R')
    const stage = await preparing
    const committing = stage?.commit()
    f.child.emit('exit', 2)
    await expect(committing).rejects.toThrow('exited before restart')
    expect(launch).toHaveBeenCalledOnce()
  })
})
