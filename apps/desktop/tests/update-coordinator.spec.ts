import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppUpdater } from 'electron-updater'
import type { WindowsUpdateStage } from '../src/updates/electron-updater/windows-stage.ts'
import { DESKTOP_HOST_PROTOCOL_VERSION } from '../src/host-protocol.ts'
import { parseDesktopRelease } from '../src/release.ts'
import type { DesktopUpdateState } from '../src/ipc.ts'
import { DesktopUpdatePreparationError } from '../src/update-error.ts'
import { zh } from '../src/locale.ts'

const quitDesktop = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ app: { isPackaged: false, quit: quitDesktop } }))
vi.mock('electron-updater', () => ({
  default: { autoUpdater: { autoDownload: true, autoInstallOnAppQuit: true } },
}))

const { DesktopUpdateCoordinator } = await import('../src/update-coordinator.ts')

describe('desktop release metadata', () => {
  it('accepts one exact release identity for Electron and dsh', () => {
    expect(parseDesktopRelease({
      schemaVersion: 1,
      version: '1.2.3',
      hostProtocolVersion: DESKTOP_HOST_PROTOCOL_VERSION,
      nodeVersion: '24.17.0',
      pnpmVersion: '11.7.0',
    })).toEqual({
      schemaVersion: 1,
      version: '1.2.3',
      hostProtocolVersion: DESKTOP_HOST_PROTOCOL_VERSION,
      nodeVersion: '24.17.0',
      pnpmVersion: '11.7.0',
    })
  })

  it('rejects invalid versions and unsupported host protocols', () => {
    const base = {
      schemaVersion: 1,
      version: '1.2.3',
      hostProtocolVersion: DESKTOP_HOST_PROTOCOL_VERSION,
      nodeVersion: '24.17.0',
      pnpmVersion: '11.7.0',
    }
    expect(() => parseDesktopRelease({ ...base, version: 'stable' })).toThrow(/invalid desktop release metadata/u)
    expect(() => parseDesktopRelease({ ...base, hostProtocolVersion: 999 })).toThrow(/invalid desktop release metadata/u)
  })
})

const coordinators: InstanceType<typeof DesktopUpdateCoordinator>[] = []
afterEach(() => {
  for (const item of coordinators.splice(0)) item.dispose()
  quitDesktop.mockClear()
  vi.restoreAllMocks()
})

type Prepare = NonNullable<ConstructorParameters<typeof DesktopUpdateCoordinator>[9]>

function fixture(
  channel: 'nightly' | 'stable' | 'develop' = 'nightly',
  version = '1.1.0-alpha.1',
  discard?: (updater: AppUpdater) => Promise<void>,
  prepare?: Prepare,
  authorizeDevelop?: () => Promise<boolean>,
) {
  const events = new EventEmitter()
  const checkForUpdates = vi.fn(async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: '1.1.0-rc.2' },
  }))
  const downloadUpdate = vi.fn(async () => {
    events.emit('download-progress', { percent: 58 })
    events.emit('download-progress', { percent: 100 })
    events.emit('update-downloaded', { version: '1.1.0-rc.2' })
    return ['verified-package']
  })
  const quitAndInstall = vi.fn()
  const beforeRestart = vi.fn<(assertPrepared: () => void) => Promise<boolean>>(async () => true)
  const downloadResult = vi.fn()
  const states: DesktopUpdateState[] = []
  const updater = Object.assign(events, { checkForUpdates, downloadUpdate, quitAndInstall }) as unknown as AppUpdater
  const coordinator = new DesktopUpdateCoordinator(
    (state) => { states.push(state); return state },
    beforeRestart, updater, () => true, () => version, downloadResult, channel, discard, undefined, prepare, undefined, authorizeDevelop,
  )
  coordinators.push(coordinator)
  return { coordinator, updater, events, states, checkForUpdates, downloadUpdate, quitAndInstall, beforeRestart, downloadResult }
}

it('checks current development access before feed, download and installation operations', async () => {
  const allow = vi.fn(async () => false)
  const f = fixture('develop', undefined, undefined, undefined, allow)
  await f.coordinator.check()
  expect(f.checkForUpdates).not.toHaveBeenCalled()
  allow.mockResolvedValueOnce(true)
  await f.coordinator.check()
  expect(f.checkForUpdates).toHaveBeenCalledOnce()
  await f.coordinator.download('1.1.0-rc.2')
  expect(f.downloadUpdate).not.toHaveBeenCalled()
  allow.mockResolvedValueOnce(true)
  await f.coordinator.download('1.1.0-rc.2')
  expect(f.downloadUpdate).toHaveBeenCalledOnce()
  await f.coordinator.install('1.1.0-rc.2')
  expect(f.beforeRestart).not.toHaveBeenCalled()
  expect(f.quitAndInstall).not.toHaveBeenCalled()
})

function installer() {
  const exit = Promise.withResolvers<Error>()
  const stage = { closed: exit.promise, commit: vi.fn(async () => {}) } satisfies WindowsUpdateStage
  return { stage, close: exit.resolve }
}

async function windowsFixture() {
  const child = installer()
  const prepare = vi.fn<Prepare>().mockResolvedValue(child.stage)
  const discard = vi.fn(async () => {})
  const f = fixture(undefined, undefined, discard, prepare)
  await f.coordinator.check()
  return {
    ...f, ...child, prepare, discard,
    get signal() {
      const call = prepare.mock.calls[0]
      if (!call) throw new Error('Background extraction did not start')
      return call[3]
    },
  }
}

describe('Windows background extraction', () => {
  const version = '1.1.0-rc.2'

  it('waits for the verified path and extraction before offering a restart', async () => {
    const f = await windowsFixture()
    const downloaded = Promise.withResolvers<undefined>()
    const verified = Promise.withResolvers<string[]>()
    const extracting = Promise.withResolvers<undefined>()
    const extracted = Promise.withResolvers<WindowsUpdateStage>()
    f.downloadUpdate.mockImplementationOnce(async () => {
      f.events.emit('update-downloaded', { version })
      downloaded.resolve(undefined)
      return verified.promise
    })
    f.prepare.mockImplementationOnce(async () => {
      extracting.resolve(undefined)
      return extracted.promise
    })
    const downloading = f.coordinator.download(version)
    await downloaded.promise
    expect(f.prepare).not.toHaveBeenCalled()
    verified.resolve(['verified.exe'])
    await Promise.race([extracting.promise, downloading])
    expect(f.prepare).toHaveBeenCalledExactlyOnceWith(f.updater, ['verified.exe'], expect.objectContaining({ version }), expect.any(AbortSignal))
    expect(f.downloadResult).not.toHaveBeenCalled()
    expect(f.states.some(state => state.phase === 'ready')).toBe(false)
    await expect(f.coordinator.install(version)).rejects.toThrow('not ready')
    expect(f.beforeRestart).not.toHaveBeenCalled()
    extracted.resolve(f.stage)
    expect(await downloading).toEqual({ phase: 'ready', version })
    expect(f.downloadResult).toHaveBeenCalledExactlyOnceWith(true)
    expect(f.stage.commit).not.toHaveBeenCalled()
    expect(quitDesktop).not.toHaveBeenCalled()
  })

  it('keeps the installer after cancellation and quits only once it accepts the handoff', async () => {
    const f = await windowsFixture()
    await f.coordinator.download(version)
    f.beforeRestart.mockResolvedValueOnce(false)
    expect(await f.coordinator.install(version)).toEqual({ phase: 'ready', version })
    expect(f.stage.commit).not.toHaveBeenCalled()
    const committing = Promise.withResolvers<undefined>()
    const accepted = Promise.withResolvers<undefined>()
    f.stage.commit.mockImplementationOnce(() => { committing.resolve(undefined); return accepted.promise })
    const installing = f.coordinator.install(version)
    await Promise.race([committing.promise, installing])
    expect(f.stage.commit).toHaveBeenCalledOnce()
    expect(quitDesktop).not.toHaveBeenCalled()
    const repeated = f.coordinator.install(version)
    accepted.resolve(undefined)
    await Promise.all([installing, repeated])
    expect(f.stage.commit).toHaveBeenCalledOnce()
    expect(f.prepare).toHaveBeenCalledOnce()
    expect(f.quitAndInstall).not.toHaveBeenCalled()
    expect(quitDesktop).toHaveBeenCalledOnce()
    f.coordinator.dispose()
    expect(f.signal.aborted).toBe(false)
  })

  it.each(['confirmation', 'commit', 'quit'])('ignores late updater errors during staged %s', async (phase) => {
    const f = await windowsFixture()
    await f.coordinator.download(version)
    const lateError = () => { f.events.emit('error', new Error('late updater failure')) }
    if (phase === 'confirmation') f.beforeRestart.mockImplementationOnce(async () => { lateError(); return true })
    if (phase === 'commit') f.stage.commit.mockImplementationOnce(async () => { lateError() })
    await f.coordinator.install(version)
    if (phase === 'quit') lateError()
    await f.coordinator.install(version)
    expect(f.states.some(state => state.phase === 'error')).toBe(false)
    expect(f.beforeRestart).toHaveBeenCalledOnce()
    expect(f.stage.commit).toHaveBeenCalledOnce()
    expect(quitDesktop).toHaveBeenCalledOnce()
    expect(f.quitAndInstall).not.toHaveBeenCalled()
  })

  it('retains the standard handoff for installers without background extraction', async () => {
    const f = await windowsFixture()
    f.prepare.mockResolvedValueOnce(undefined)
    await f.coordinator.download(version)
    await f.coordinator.install(version)
    expect(f.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true)
    expect(quitDesktop).not.toHaveBeenCalled()
  })

  it('does not start extraction for a different download than the user approved', async () => {
    const f = await windowsFixture()
    f.downloadUpdate.mockImplementationOnce(async () => {
      f.events.emit('update-downloaded', { version: '2.0.0' })
      return ['other.exe']
    })
    expect(await f.coordinator.download(version)).toMatchObject({ phase: 'error', failedOperation: 'download', version })
    expect(f.prepare).not.toHaveBeenCalled()
    expect(f.quitAndInstall).not.toHaveBeenCalled()
  })

  it('withholds readiness on extraction failure and retries on a new download request', async () => {
    const f = await windowsFixture()
    f.prepare.mockRejectedValueOnce(new Error('extraction failed'))
    expect(await f.coordinator.download(version)).toMatchObject({ phase: 'error', failedOperation: 'download', version })
    expect(f.downloadResult).toHaveBeenCalledExactlyOnceWith(false, 'download_failed')
    await expect(f.coordinator.install(version)).rejects.toThrow('not ready')
    expect(await f.coordinator.download(version)).toEqual({ phase: 'ready', version })
    expect(f.prepare).toHaveBeenCalledTimes(2)
    expect(f.quitAndInstall).not.toHaveBeenCalled()
  })

  it('withdraws a ready installer that exits before restart approval', async () => {
    const f = await windowsFixture()
    await f.coordinator.download(version)
    f.close(new Error('installer exited'))
    await f.stage.closed
    expect(f.coordinator.state).toMatchObject({ phase: 'error', failedOperation: 'download', version })
    await expect(f.coordinator.install(version)).rejects.toThrow('not ready')
    expect(f.beforeRestart).not.toHaveBeenCalled()
    expect(f.quitAndInstall).not.toHaveBeenCalled()
  })

  it('can detect installer loss during confirmation before stopping tasks', async () => {
    const f = await windowsFixture()
    await f.coordinator.download(version)
    const stop = vi.fn()
    f.beforeRestart.mockImplementationOnce(async (assertPrepared) => {
      f.close(new Error('installer exited'))
      await f.stage.closed
      assertPrepared()
      stop()
      return true
    })
    expect(await f.coordinator.install(version)).toMatchObject({ phase: 'error', failedOperation: 'install', version })
    expect(stop).not.toHaveBeenCalled()
    expect(f.stage.commit).not.toHaveBeenCalled()
  })

  it('reports an installation failure when the installer exits while Desktop stops its tasks', async () => {
    const f = await windowsFixture()
    await f.coordinator.download(version)
    f.beforeRestart.mockImplementationOnce(async () => {
      f.close(new Error('installer exited'))
      await f.stage.closed
      return true
    })
    expect(await f.coordinator.install(version)).toMatchObject({ phase: 'error', failedOperation: 'install', version })
    expect(f.stage.commit).not.toHaveBeenCalled()
    expect(f.quitAndInstall).not.toHaveBeenCalled()
    expect(quitDesktop).not.toHaveBeenCalled()
  })

  it('prepares a fresh installer on explicit retry after a failed handoff', async () => {
    const f = await windowsFixture()
    await f.coordinator.download(version)
    f.stage.commit.mockImplementationOnce(async () => {
      const failure = new Error('installer exited before acknowledgement')
      f.close(failure)
      throw failure
    })
    expect(await f.coordinator.install(version)).toMatchObject({ phase: 'error', failedOperation: 'install', version })
    expect(quitDesktop).not.toHaveBeenCalled()
    expect(f.prepare).toHaveBeenCalledOnce()
    const replacement = installer()
    f.prepare.mockResolvedValueOnce(replacement.stage)
    await f.coordinator.install(version)
    expect(f.prepare).toHaveBeenCalledTimes(2)
    expect(f.stage.commit).toHaveBeenCalledOnce()
    expect(replacement.stage.commit).toHaveBeenCalledOnce()
    expect(f.quitAndInstall).not.toHaveBeenCalled()
    expect(quitDesktop).toHaveBeenCalledOnce()
  })

  it('aborts the ready installer on ordinary quit without reporting a download error', async () => {
    const f = await windowsFixture()
    await f.coordinator.download(version)
    const count = f.states.length
    f.coordinator.dispose()
    expect(f.signal.aborted).toBe(true)
    f.close(new Error('cancelled'))
    await f.stage.closed
    expect(f.states).toHaveLength(count)
    expect(f.stage.commit).not.toHaveBeenCalled()
  })

  it.each(['extracting', 'ready'])('retires the %s installer before discarding its cache on a channel change', async (phase) => {
    const f = await windowsFixture()
    const extracting = Promise.withResolvers<undefined>()
    if (phase === 'extracting') {
      f.prepare.mockImplementationOnce(async () => {
        extracting.resolve(undefined)
        throw await f.stage.closed
      })
    }
    const downloading = f.coordinator.download(version)
    await Promise.race([extracting.promise, downloading])
    const aborted = Promise.withResolvers<undefined>()
    f.signal.addEventListener('abort', () => { aborted.resolve(undefined) }, { once: true })
    const switching = f.coordinator.switchChannel('stable', async () => {})
    await Promise.race([aborted.promise, switching])
    expect(f.discard).not.toHaveBeenCalled()
    expect(f.checkForUpdates).toHaveBeenCalledOnce()
    f.close(new Error('cancelled'))
    await Promise.all([downloading, switching])
    expect(f.discard).toHaveBeenCalledOnce()
    expect(f.checkForUpdates).toHaveBeenCalledTimes(2)
    expect(f.states.some(state => state.phase === 'error')).toBe(false)
    if (phase === 'extracting') expect(f.downloadResult).not.toHaveBeenCalled()
    expect(f.stage.commit).not.toHaveBeenCalled()
  })
})

describe('desktop update coordinator', () => {
  it.each(['darwin', 'win32'] as const)('transfers the complete application package on %s', (platform) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
    expect(fixture().updater.disableDifferentialDownload).toBe(platform === 'darwin')
  })

  it.each(['stop-failed', 'fullscreen-timeout'] as const)('keeps safe %s diagnostics separate and clears them on an explicit retry', async (kind) => {
    const f = fixture()
    await f.coordinator.check()
    await f.coordinator.download('1.1.0-rc.2')
    f.beforeRestart.mockRejectedValueOnce(new DesktopUpdatePreparationError(kind, zh.updateStopFailed, 'exit 0; shutdown acknowledged false'))
    expect(await f.coordinator.install('1.1.0-rc.2')).toEqual({ phase: 'error', version: '1.1.0-rc.2',
      failedOperation: 'install', preparationFailure: kind, message: zh.updateStopFailed,
      technicalDetails: 'exit 0; shutdown acknowledged false' })
    expect(f.quitAndInstall).not.toHaveBeenCalled()
    f.beforeRestart.mockResolvedValueOnce(false)
    expect(await f.coordinator.install('1.1.0-rc.2')).toEqual({ phase: 'ready', version: '1.1.0-rc.2' })
    expect(f.quitAndInstall).not.toHaveBeenCalled()
  })

  it('reports an asynchronous quitAndInstall failure and retries only on explicit request', async () => {
    const f = fixture()
    await f.coordinator.check()
    await f.coordinator.download('1.1.0-rc.2')
    await f.coordinator.install('1.1.0-rc.2')
    f.events.emit('error', new Error('installer could not start'))
    expect(f.coordinator.state).toMatchObject({ phase: 'error', failedOperation: 'install', message: 'installer could not start' })
    expect(f.quitAndInstall).toHaveBeenCalledOnce()
    expect(await f.coordinator.install('1.1.0-rc.2')).toEqual({ phase: 'installing', version: '1.1.0-rc.2' })
    expect(f.quitAndInstall).toHaveBeenCalledTimes(2)
    expect(f.downloadUpdate).toHaveBeenCalledOnce()
  })

  it('waits for platform preparation after its downloaded event and rejects stale download approval', async () => {
    const f = fixture()
    const prepared = Promise.withResolvers<string[]>()
    f.downloadUpdate.mockImplementationOnce(async () => {
      f.events.emit('update-downloaded', { version: '1.1.0-rc.2' })
      return prepared.promise
    })
    await f.coordinator.check()
    await expect(f.coordinator.download('1.1.0-rc.1')).rejects.toThrow(/stale/u)
    const downloading = f.coordinator.download('1.1.0-rc.2')
    await Promise.resolve()
    await Promise.resolve()
    try {
      expect(f.coordinator.state.phase).not.toBe('ready')
      await expect(f.coordinator.install('1.1.0-rc.2')).rejects.toThrow(/not ready/u)
    } finally { prepared.resolve(['verified']); await downloading }
    expect(f.coordinator.state.phase).toBe('ready')
  })

  it('consumes late updater errors until an in-flight check settles after disposal', async () => {
    const f = fixture()
    const checked = Promise.withResolvers<{ isUpdateAvailable: boolean; updateInfo: { version: string } }>()
    f.checkForUpdates.mockImplementation(() => checked.promise)
    const pending = f.coordinator.check()
    await Promise.resolve()
    f.coordinator.dispose()
    expect(() => f.events.emit('error', new Error('late network failure'))).not.toThrow()
    checked.reject(new Error('offline'))
    await pending
    await Promise.resolve()
    expect(f.events.listenerCount('error')).toBe(0)
  })

  it('checks, downloads on demand, then requires separate installation approval', async () => {
    const f = fixture()
    await f.coordinator.check()
    expect(f.downloadUpdate).not.toHaveBeenCalled()
    await expect(f.coordinator.install('1.1.0-rc.2')).rejects.toThrow(/not ready/u)
    await f.coordinator.download('1.1.0-rc.2')
    expect(f.quitAndInstall).not.toHaveBeenCalled()
    expect(f.beforeRestart).not.toHaveBeenCalled()
    expect(f.coordinator.state).toEqual({ phase: 'ready', version: '1.1.0-rc.2' })
    await f.coordinator.install('1.1.0-rc.2')
    expect(f.beforeRestart).toHaveBeenCalledOnce()
    expect(f.quitAndInstall).toHaveBeenCalledWith(true, true)
    expect(f.states.map(state => state.phase)).toEqual([
      'available', 'downloading', 'downloading', 'verifying', 'ready', 'installing',
    ])
    expect(f.updater).toMatchObject({
      autoDownload: false, autoInstallOnAppQuit: false, channel: 'nightly',
      allowPrerelease: true, allowDowngrade: false,
    })
  })

  it('joins checks and downloads without retargeting a prepared release', async () => {
    const f = fixture()
    const checked = Promise.withResolvers<{ isUpdateAvailable: boolean; updateInfo: { version: string } }>()
    f.checkForUpdates.mockImplementation(() => checked.promise)
    const checking = f.coordinator.check()
    const manual = f.coordinator.check(true)
    const firstDownload = f.coordinator.download('1.1.0-rc.2')
    const secondDownload = f.coordinator.download('1.1.0-rc.2')
    checked.resolve({ isUpdateAvailable: true, updateInfo: { version: '1.1.0-rc.2' } })
    await Promise.all([checking, manual, firstDownload, secondDownload])
    expect(f.checkForUpdates).toHaveBeenCalledOnce()
    expect(f.downloadUpdate).toHaveBeenCalledOnce()
    await f.coordinator.check(true)
    expect(f.checkForUpdates).toHaveBeenCalledOnce()
    await expect(f.coordinator.install('1.2.0')).rejects.toThrow(/not ready/u)
  })

  it('keeps automatic failures silent and exposes a manual caller joining the same check', async () => {
    const f = fixture()
    f.checkForUpdates.mockRejectedValue(new Error('offline'))
    expect(await f.coordinator.check()).toMatchObject({ phase: 'error', failedOperation: 'check' })
    expect(f.states).toEqual([])
    await Promise.all([f.coordinator.check(), f.coordinator.check(true)])
    expect(f.states).toEqual([expect.objectContaining({ phase: 'error', failedOperation: 'check' })])
    expect(f.downloadUpdate).not.toHaveBeenCalled()
  })

  it.each(['1.0.0', '1.1.0-alpha.1', 'invalid'])('does not download or install inapplicable version %s', async (version) => {
    const f = fixture()
    f.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version } })
    await f.coordinator.check()
    await expect(f.coordinator.download('1.1.0-rc.2')).rejects.toThrow(/no checked update/u)
    expect(f.downloadUpdate).not.toHaveBeenCalled()
  })

  it('retains retry state after download failure and never equates 100 percent with readiness', async () => {
    const f = fixture()
    f.downloadUpdate.mockImplementationOnce(async () => {
      f.events.emit('download-progress', { percent: 100 })
      throw new Error('signature rejected')
    })
    await f.coordinator.check()
    expect(await f.coordinator.download('1.1.0-rc.2')).toMatchObject({ phase: 'error', failedOperation: 'download' })
    await expect(f.coordinator.install('1.1.0-rc.2')).rejects.toThrow(/not ready/u)
    await f.coordinator.download('1.1.0-rc.2')
    expect(f.coordinator.state.phase).toBe('ready')
    expect(f.quitAndInstall).not.toHaveBeenCalled()
  })

  it('refuses handoff after failed task preparation while retaining the prepared package', async () => {
    const f = fixture()
    f.beforeRestart.mockRejectedValueOnce(new Error('tasks could not stop'))
    await f.coordinator.check()
    await f.coordinator.download('1.1.0-rc.2')
    expect(await f.coordinator.install('1.1.0-rc.2')).toMatchObject({ phase: 'error', failedOperation: 'install' })
    expect(f.quitAndInstall).not.toHaveBeenCalled()
    await f.coordinator.install('1.1.0-rc.2')
    expect(f.downloadUpdate).toHaveBeenCalledOnce()
    expect(f.quitAndInstall).toHaveBeenCalledOnce()
  })

  it('does not publish late check completion after disposal', async () => {
    const f = fixture()
    const checked = Promise.withResolvers<{ isUpdateAvailable: boolean; updateInfo: { version: string } }>()
    f.checkForUpdates.mockImplementation(() => checked.promise)
    const pending = f.coordinator.check()
    f.coordinator.dispose()
    checked.resolve({ isUpdateAvailable: true, updateInfo: { version: '1.1.0-rc.2' } })
    await pending
    expect(f.states).toEqual([])
    expect(f.events.listenerCount('download-progress')).toBe(0)
  })
})


it('reports one download result when callers share an operation and none for cached readiness', async () => {
  const f = fixture()
  await f.coordinator.check()
  await Promise.all([f.coordinator.download('1.1.0-rc.2'), f.coordinator.download('1.1.0-rc.2')])
  await f.coordinator.download('1.1.0-rc.2')
  expect(f.downloadResult).toHaveBeenCalledExactlyOnceWith(true)
})


it.each([new DesktopUpdatePreparationError('stop-failed', 'private diagnostic'), new Error('private URL')])('reports safe download failure classification: %s', async (error) => {
  const f = fixture()
  await f.coordinator.check()
  f.downloadUpdate.mockRejectedValueOnce(error)
  await f.coordinator.download('1.1.0-rc.2')
  expect(f.downloadResult).toHaveBeenCalledExactlyOnceWith(false, error instanceof DesktopUpdatePreparationError ? 'stop-failed' : 'download_failed')
  expect(JSON.stringify(f.downloadResult.mock.calls)).not.toContain('private')
})


it.each(['nightly', 'stable', 'develop'] as const)('accepts newer prereleases on the selected %s channel', async (channel) => {
  const f = fixture(channel, '1.0.0')
  expect(f.updater.channel).toBe(channel)
  expect(f.updater.allowPrerelease).toBe(true)
  expect(f.updater.allowDowngrade).toBe(false)
  for (const version of ['1.1.0-alpha.1', '1.1.0-rc.2', '1.1.0']) {
    f.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version } })
    expect(await f.coordinator.check()).toMatchObject({ phase: 'available', version })
    expect(f.updater.channel).toBe(channel)
  }
})

it.each(['nightly', 'stable', 'develop'] as const)('rejects older, equal and malformed versions on %s', async (channel) => {
  for (const version of ['0.9.0', '1.0.0-rc.1', '1.0.0', 'invalid']) {
    const f = fixture(channel, '1.0.0')
    f.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version } })
    expect((await f.coordinator.check()).phase).toBe(version === 'invalid' ? 'error' : 'idle')
    await expect(f.coordinator.download(version)).rejects.toThrow(/no checked update/u)
    await expect(f.coordinator.install(version)).rejects.toThrow(/confirmed target is not ready/u)
    expect(f.downloadUpdate).not.toHaveBeenCalled()
    expect(f.quitAndInstall).not.toHaveBeenCalled()
  }
})


it('retires a downloaded target and rejects its old confirmation after switching', async () => {
  const f = fixture()
  await f.coordinator.check()
  const revision = f.coordinator.revision
  await f.coordinator.download('1.1.0-rc.2')
  const save = vi.fn(async () => {})
  f.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: '1.2.0' } })
  await f.coordinator.switchChannel('stable', save)
  expect(save).toHaveBeenCalledOnce()
  expect(f.coordinator.selectedChannel).toBe('stable')
  expect(f.updater.allowDowngrade).toBe(false)
  expect(f.coordinator.state).toMatchObject({ phase: 'available', version: '1.2.0' })
  await f.coordinator.install('1.1.0-rc.2', revision)
  expect(f.quitAndInstall).not.toHaveBeenCalled()
})

it('leaves the current target intact if saving the choice fails', async () => {
  const f = fixture()
  await f.coordinator.check()
  await f.coordinator.download('1.1.0-rc.2')
  await expect(f.coordinator.switchChannel('stable', () => Promise.reject(new Error('read only')))).rejects.toThrow('read only')
  expect(f.coordinator.selectedChannel).toBe('nightly')
  expect(f.coordinator.state.phase).toBe('ready')
  await f.coordinator.install('1.1.0-rc.2')
  expect(f.quitAndInstall).toHaveBeenCalledOnce()
})

it('discards a check result that belongs to the previous channel', async () => {
  const f = fixture()
  const started = Promise.withResolvers<undefined>()
  const checked = Promise.withResolvers<{ isUpdateAvailable: boolean; updateInfo: { version: string } }>()
  f.checkForUpdates.mockImplementationOnce(() => { started.resolve(undefined); return checked.promise })
  const checking = f.coordinator.check()
  await started.promise
  const saved = Promise.withResolvers<undefined>()
  const switching = f.coordinator.switchChannel('stable', async () => { saved.resolve(undefined) })
  await saved.promise
  f.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: '1.2.0' } })
  checked.resolve({ isUpdateAvailable: true, updateInfo: { version: '9.0.0-alpha.1' } })
  await Promise.all([checking, switching])
  expect(f.states.some(state => state.version === '9.0.0-alpha.1')).toBe(false)
  expect(f.coordinator.state).toMatchObject({ phase: 'available', version: '1.2.0' })
})

it('does not check or install while startup channel configuration is invalid', async () => {
  const f = fixture()
  f.coordinator.suspendConfiguration('/settings.json')
  expect(f.coordinator.configurationFailure).toBe('startup')
  await f.coordinator.check(true)
  await f.coordinator.download('1.1.0-rc.2')
  expect(f.checkForUpdates).not.toHaveBeenCalled()
  expect(f.downloadUpdate).not.toHaveBeenCalled()
  expect(f.coordinator.state).toMatchObject({ phase: 'error', failedOperation: 'configuration' })
  await f.coordinator.switchChannel('nightly', async () => {})
  expect(f.coordinator.state.phase).toBe('available')
  expect(f.coordinator.configurationFailure).toBeUndefined()
})


it('waits for a cancelled download before checking the new channel and ignores late progress', async () => {
  const f = fixture()
  const entered = Promise.withResolvers<undefined>()
  const finished = Promise.withResolvers<string[]>()
  f.downloadUpdate.mockImplementationOnce(async () => { entered.resolve(undefined); return finished.promise })
  await f.coordinator.check()
  const downloading = f.coordinator.download('1.1.0-rc.2')
  await entered.promise
  const persisted = Promise.withResolvers<undefined>()
  const switching = f.coordinator.switchChannel('stable', async () => { persisted.resolve(undefined) })
  await persisted.promise
  await Promise.resolve()
  const count = f.states.length
  f.events.emit('download-progress', { percent: 99 })
  f.events.emit('update-downloaded', { version: '1.1.0-rc.2' })
  expect(f.states).toHaveLength(count)
  expect(f.checkForUpdates).toHaveBeenCalledTimes(1)
  f.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: '1.2.0' } })
  finished.resolve([])
  await Promise.all([downloading, switching])
  expect(f.coordinator.state).toEqual({ phase: 'available', version: '1.2.0' })
  expect(f.downloadResult).not.toHaveBeenCalled()
  expect(f.updater.allowDowngrade).toBe(false)
})

it('rejects a channel switch during installation preparation without persisting it', async () => {
  const f = fixture()
  await f.coordinator.check()
  await f.coordinator.download('1.1.0-rc.2')
  const preparation = Promise.withResolvers<boolean>()
  f.beforeRestart.mockReturnValueOnce(preparation.promise)
  const installing = f.coordinator.install('1.1.0-rc.2')
  const save = vi.fn(async () => {})
  await expect(f.coordinator.switchChannel('stable', save)).rejects.toThrow('installation is in progress')
  expect(save).not.toHaveBeenCalled()
  preparation.resolve(false)
  await installing
  expect(f.coordinator.state.phase).toBe('ready')
})


it('does not accept a channel switch after installer handoff even if a later error is reported', async () => {
  const f = fixture()
  await f.coordinator.check()
  await f.coordinator.download('1.1.0-rc.2')
  await f.coordinator.install('1.1.0-rc.2')
  f.events.emit('error', new Error('native updater failed after handoff'))
  expect(f.coordinator.state.phase).toBe('error')
  const save = vi.fn(async () => {})
  await expect(f.coordinator.switchChannel('stable', save)).rejects.toThrow('installation is in progress')
  expect(save).not.toHaveBeenCalled()
})

it('suspends updates if retiring a downloaded target fails and recovers on a later switch', async () => {
  const discard = vi.fn().mockRejectedValueOnce(new Error('native target busy')).mockResolvedValueOnce(undefined)
  const f = fixture('nightly', '1.1.0-alpha.1', discard)
  await f.coordinator.check()
  await f.coordinator.download('1.1.0-rc.2')
  await expect(f.coordinator.switchChannel('stable', async () => {})).rejects.toThrow('native target busy')
  expect(f.coordinator.configurationFailure).toBe('cleanup')
  expect(f.coordinator.state).toMatchObject({ phase: 'error', failedOperation: 'configuration' })
  const checks = f.checkForUpdates.mock.calls.length
  await f.coordinator.check(true)
  await expect(f.coordinator.install('1.1.0-rc.2')).rejects.toThrow('channel selection is not ready')
  expect(f.checkForUpdates).toHaveBeenCalledTimes(checks)
  expect(f.quitAndInstall).not.toHaveBeenCalled()
  await f.coordinator.switchChannel('stable', async () => {})
  expect(f.coordinator.configurationFailure).toBeUndefined()
})


it.each(['idle', 'downloading', 'ready'] as const)('preserves %s when the current channel is selected again', async (phase) => {
  const f = fixture()
  const save = vi.fn(async () => {})
  const pending = Promise.withResolvers<string[]>()
  const started = Promise.withResolvers<undefined>()
  let downloading: Promise<DesktopUpdateState> | undefined
  if (phase !== 'idle') {
    await f.coordinator.check()
    if (phase === 'downloading') f.downloadUpdate.mockImplementationOnce(() => { started.resolve(undefined); return pending.promise })
    downloading = f.coordinator.download('1.1.0-rc.2')
    if (phase === 'ready') await downloading
    else await started.promise
  }
  const before = f.coordinator.state
  const revision = f.coordinator.revision
  const checks = f.checkForUpdates.mock.calls.length
  try {
    expect(await f.coordinator.switchChannel('nightly', save)).toBe('unchanged')
    expect(save).not.toHaveBeenCalled()
    expect(f.coordinator.state).toBe(before)
    expect(f.coordinator.revision).toBe(revision)
    expect(f.checkForUpdates).toHaveBeenCalledTimes(checks)
  } finally {
    pending.resolve(['verified-package'])
    await downloading
  }
})

it.each([
  ['ENOSPC', 'space'], ['EACCES', 'permission'], ['EPERM', 'permission'], ['EROFS', 'permission'], ['EBUSY', 'busy'],
] as const)('reports the current %s download failure without attributing it to cleanup', async (code, kind) => {
  const f = fixture()
  await f.coordinator.check()
  f.downloadUpdate.mockRejectedValueOnce(Object.assign(new Error('write failed'), {
    code, path: '/cache/new.zip', dest: '/cache/pending/new.zip',
  }))
  const state = await f.coordinator.download('1.1.0-rc.2')
  expect(state).toMatchObject({ phase: 'error', failedOperation: 'download', downloadFailure: kind,
    technicalDetails: `${code}\nwrite failed\n/cache/new.zip\n/cache/pending/new.zip` })
  await expect(f.coordinator.install('1.1.0-rc.2')).rejects.toThrow('not ready')
  expect((await f.coordinator.download('1.1.0-rc.2')).phase).toBe('ready')
  expect(f.coordinator.state.downloadFailure).toBeUndefined()
})

it('does not diagnose a filesystem cause from error wording alone', async () => {
  const f = fixture()
  await f.coordinator.check()
  f.downloadUpdate.mockRejectedValueOnce(new Error('ENOSPC or EACCES in a remote response'))
  expect((await f.coordinator.download('1.1.0-rc.2')).downloadFailure).toBeUndefined()
})
