/** User-authorized downloads and separate installation of one version-bound Desktop release. */

import { HarnessError } from '@deepseek-ai/dsh-error'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import electronUpdater, { type AppUpdater, type NsisUpdater, type ProgressInfo, type UpdateInfo, type UpdateCheckResult } from 'electron-updater'
import { gt, valid } from 'semver'
import type { ClientDiagnostics } from './client-diagnostics.ts'
import { UpdateDiagnostics } from './update-diagnostics.ts'
import { WindowsVerification } from './updates/electron-updater/windows-verification.ts'
import type { DesktopUpdateState } from './ipc.ts'
import { DesktopUpdateHttpExecutor } from './updates/electron-updater/http-executor.ts'
import { installDesktopUpdateProvider } from './updates/electron-updater/provider.ts'
import { DesktopUpdatePreparationError, downloadFailureDetails } from './update-error.ts'
import type { DesktopUpdateChannel } from './update-channel.ts'
import type { DesktopUpdateConfigVersion } from './update-settings.ts'
import { selectUpdateChannel } from './updates/electron-updater/channel.ts'
import { discardDesktopUpdate } from './updates/electron-updater/discard.ts'
import { prepareWindowsStage, type WindowsUpdateStage } from './updates/electron-updater/windows-stage.ts'

const { autoUpdater } = electronUpdater

/** Owns one updater target until its download and installation settle. */
export class DesktopUpdateCoordinator {
  private readonly diagnostics: UpdateDiagnostics
  private readonly windows?: WindowsVerification
  private current: DesktopUpdateState = { phase: 'idle' }
  private release: { kind: 'none' } | { kind: 'checked'; info: UpdateInfo }
    | { kind: 'handed-off'; info: UpdateInfo; installer: 'stage' | 'updater' }
    | { kind: 'downloaded'; info: UpdateInfo; stage?: WindowsUpdateStage } = { kind: 'none' }
  private transfer: { generation: number; received: boolean } | undefined
  private preparation: AbortController | undefined
  private disposed = false
  private generation = 0
  private switching = 0
  private switchTail: Promise<void> = Promise.resolve()
  private cancellation: UpdateCheckResult['cancellationToken']
  private configurationError: 'startup' | 'cleanup' | undefined
  private checkOperation: Promise<DesktopUpdateState> | undefined
  private downloadOperation: Promise<DesktopUpdateState> | undefined
  private installOperation: Promise<DesktopUpdateState> | undefined

  private readonly onProgress = (progress: ProgressInfo): void => {
    if (this.transfer?.generation !== this.generation || this.transfer.received) return
    const percent = Math.min(100, Math.max(0, progress.percent))
    this.setState({ phase: percent >= 100 ? 'verifying' : 'downloading', ...this.target(), percent })
  }

  private readonly onDownloaded = (info: UpdateInfo): void => {
    if (this.transfer?.generation !== this.generation || info.version !== this.candidate) return
    this.transfer.received = true
  }

  private readonly onError = (error: Error): void => {
    // Only quitAndInstall reports asynchronous installation failures through the updater.
    if (this.release.kind === 'handed-off' && this.release.installer === 'updater' && this.current.phase === 'installing') {
      this.setState(this.failure(error, 'install'))
    }
  }

  /**
   * @param publish - Receives observable states for every Desktop window.
   * @param beforeRestart - Rechecks the prepared release after authorization and before stopping owned processes.
   * @param updater - Process-owned Electron updater, replaceable at the network/platform test boundary.
   * @param enabled - Whether this process has a packaged update source.
   * @param currentVersion - Actual installed application version.
   * @param downloadResult - Once per completed download attempt, including platform preparation failures.
   * @param channel - Initial runtime channel; omitted test/local callers retain nightly.
   * @param discard - Clears settled library targets and platform resources before another channel is used.
   * @param feedState - Samples current settings config generation, unlock status, and bundled dsh version for feed headers.
   * @param prepare - Starts background extraction only for the packaged Windows updater.
   * @param history - Optional local operation history, independent of qualification journals.
   * @param authorizeDevelop - Revalidate an account-restricted feed before checking or using a release.
   */
  constructor(
    private readonly publish: (state: DesktopUpdateState) => DesktopUpdateState,
    private readonly beforeRestart: (assertPrepared: () => void) => Promise<boolean>,
    private readonly updater: AppUpdater = autoUpdater,
    private readonly enabled: () => boolean = () => app.isPackaged && existsSync(join(process.resourcesPath, 'app-update.yml')),
    private readonly currentVersion: () => string = () => app.getVersion(),
    private readonly downloadResult?: (success: boolean, reason?: string) => void,
    private channel: DesktopUpdateChannel = 'nightly',
    private readonly discard: (updater: AppUpdater) => Promise<void> = discardDesktopUpdate,
    private readonly feedState?: () => {
      readonly configVersion: DesktopUpdateConfigVersion
      readonly unlocked: boolean
      readonly bundledDshVersion?: string
    },
    private readonly prepare: typeof prepareWindowsStage | undefined =
      process.platform === 'win32' && updater === autoUpdater && app.isPackaged ? prepareWindowsStage : undefined,
    history?: ClientDiagnostics,
    private readonly authorizeDevelop?: () => Promise<boolean>,
  ) {
    this.diagnostics = new UpdateDiagnostics(history)
    if (updater === autoUpdater) {
      if (process.platform === 'win32' && app.isPackaged) {
        this.windows = new WindowsVerification(updater as NsisUpdater, this.diagnostics)
      }
      // electron-updater omits this internal transport property from its public declarations.
      // Real-Electron qualification exercises the pinned dependency integration.
      const transportOwner = updater as AppUpdater & { httpExecutor: DesktopUpdateHttpExecutor }
      transportOwner.httpExecutor = new DesktopUpdateHttpExecutor(
        Number(process.env.DSH_DESKTOP_UPDATE_HTTP_IDLE_TIMEOUT_MS ?? 60_000),
        (authInfo, callback) => { updater.emit('login', authInfo, callback) },
      )
      installDesktopUpdateProvider(updater, () => {
        const state = this.feedState?.()
        const clientVersion = this.currentVersion()
        return {
          configVersion: state?.configVersion ?? '0',
          channel: this.channel,
          channelSource: state?.unlocked === true ? 'explicit' : 'default',
          clientVersion,
          bundledDshVersion: state?.bundledDshVersion ?? clientVersion,
        }
      })
    }
    this.updater.autoDownload = false
    this.updater.autoInstallOnAppQuit = false
    // macOS installs the complete application zip, so its blockmap diff re-fetches nearly the whole archive
    // as sequential range requests instead of one stream; Windows keeps the installer's smaller diff.
    this.updater.disableDifferentialDownload = process.platform === 'darwin'
    selectUpdateChannel(this.updater, channel)
    this.updater.on('download-progress', this.onProgress)
    this.updater.on('update-downloaded', this.onDownloaded)
    this.updater.on('error', this.onError)
  }

  /** Latest observable state; complete download identity remains main-process-owned. */
  get state(): DesktopUpdateState { return this.current }

  /** Reason ordinary updates are suspended, independently of the last operation result. */
  get configurationFailure(): 'startup' | 'cleanup' | undefined { return this.configurationError }

  /** Selected runtime channel, including while a new feed is being checked. */
  get selectedChannel(): DesktopUpdateChannel { return this.channel }

  /** Revision captured by confirmations so channel changes invalidate old user actions. */
  get revision(): number { return this.generation }

  /**
   * Suspend ordinary updates when settings or previous-target cleanup are invalid.
   * @param detail - File path and safe diagnostic, without document contents.
   * @param reason - Startup validation or retirement of a previous target.
   */
  suspendConfiguration(detail: string, reason: 'startup' | 'cleanup' = 'startup'): void {
    this.configurationError = reason
    this.diagnostics.begin('configuration')
    this.setState({ phase: 'error', failedOperation: 'configuration', message: detail,
      ...this.diagnostics.fail(undefined, 'configuration') })
  }

  /**
   * Persist a UI choice, retire the old target, and check the selected feed.
   * Accepted choices serialize; installation cannot start while any choice is pending.
   * Persistence failure leaves the previous channel and target intact. Cleanup failure
   * suspends updates until another explicit switch successfully retires the target.
   * @param channel - Validated UI choice.
   * @param persist - Atomic settings save; rejects before a choice is applied on failure.
   * @returns Whether the selection changed; healthy repeated choices preserve the current operation.
   */
  switchChannel(
    channel: DesktopUpdateChannel,
    persist: () => Promise<void>,
  ): Promise<'applied' | 'unchanged'> {
    this.assertLive()
    if (this.installOperation !== undefined || this.current.phase === 'installing' || this.release.kind === 'handed-off') {
      return Promise.reject(new Error('desktop update: installation is in progress'))
    }
    this.switching++
    const operation = this.switchTail.then(async () => {
      this.assertLive()
      if (channel === this.channel && this.configurationError === undefined) return 'unchanged' as const
      await persist()
      this.generation++
      this.diagnostics.end(undefined, true)
      this.cancellation?.cancel()
      this.preparation?.abort()
      const stage = this.release.kind === 'downloaded' ? this.release.stage : undefined
      await Promise.allSettled([this.checkOperation, this.downloadOperation, stage?.closed])
      this.assertLive()
      this.release = { kind: 'none' }
      this.cancellation = undefined
      try { await this.discard(this.updater) } catch (error) {
        this.suspendConfiguration('desktop update: could not retire the previous update', 'cleanup')
        throw error
      }
      this.channel = channel
      selectUpdateChannel(this.updater, channel)
      this.configurationError = undefined
      this.setState({ phase: 'checking' })
      const result = await this.doCheck()
      if (result.phase === 'error') this.setState(result)
      return 'applied' as const
    }).finally(() => { this.switching-- })
    this.switchTail = operation.then(() => {}).catch(() => { /* The caller reports this selection's failure; later choices may retry. */ })
    return operation
  }

  /**
   * Check metadata without downloading, joining any current check.
   * @param manual - Whether a failed check must remain visible in the status indicator.
   * @returns The check result, including a silent automatic failure when applicable.
   */
  async check(manual = false): Promise<DesktopUpdateState> {
    this.assertLive()
    if (this.configurationError !== undefined || this.switching > 0
      || this.downloadOperation !== undefined || this.installOperation !== undefined || this.downloaded) return this.current
    if (!manual && this.current.phase === 'error' && this.current.failedOperation === 'download') return this.current
    this.checkOperation ??= Promise.resolve().then(() => this.doCheck())
      .finally(() => { this.checkOperation = undefined })
    const result = await this.checkOperation
    if (manual && result.phase === 'error') this.setState(result)
    return result
  }

  /**
   * @param version - Version shown in the user's download confirmation.
   * @param revision - Revision captured by the download confirmation; omitted uses the current target.
   * @returns Download readiness or failure, without authorizing installation.
   */
  async download(version: string, revision = this.generation): Promise<DesktopUpdateState> {
    this.assertLive()
    if (this.channel === 'develop' && this.authorizeDevelop && !await this.authorizeDevelop()) return this.current
    this.assertLive()
    if (revision !== this.generation || this.configurationError !== undefined || this.switching > 0) return this.current
    if (this.downloaded || this.installOperation !== undefined) return this.current
    const generation = this.generation
    this.downloadOperation ??= Promise.resolve().then(async () => {
      await this.checkOperation
      if (generation !== this.generation) return this.current
      this.assertLive()
      if (this.release.kind !== 'checked') throw new Error('desktop update: no checked update is available')
      if (version !== this.candidate) throw new Error('desktop update: download confirmation is stale')
      const { info } = this.release
      const stale = (): boolean => generation !== this.generation || this.disposed
      const transfer = { generation, received: false }
      this.transfer = transfer
      this.diagnostics.begin('download', version)
      this.setState({ phase: 'downloading', version, percent: 0 })
      try {
        if (this.windows) {
          await this.windows.begin()
          if (stale()) return this.current
        }
        const paths = await this.updater.downloadUpdate(this.cancellation)
        if (stale()) return this.current
        if (!transfer.received) throw new Error('desktop update: platform preparation did not report readiness')
        if (this.windows) {
          await this.windows.beforeStage(paths)
          if (stale()) return this.current
        }
        this.diagnostics.end()
        let stage: WindowsUpdateStage | undefined
        if (this.prepare) {
          this.diagnostics.begin('inspect', version)
          this.preparation = new AbortController()
          if (this.current.phase !== 'verifying') this.setState({ phase: 'verifying', version, percent: 100 })
          stage = await this.prepare(this.updater, paths, info, this.preparation.signal)
          if (this.preparation.signal.aborted) {
            await stage?.closed
            return this.current
          }
        }
        this.diagnostics.end()
        this.release = { kind: 'downloaded', info, ...(stage && { stage }) }
        if (stage) this.watchStage(stage, generation)
        this.downloadResult?.(true)
        return this.setState({ phase: 'ready', version })
      } catch (error) {
        if (stale()) return this.current
        this.preparation?.abort()
        this.release = { kind: 'checked', info }
        this.downloadResult?.(false, error instanceof DesktopUpdatePreparationError ? error.kind : 'download_failed')
        return this.setState(this.failure(error, 'download'))
      }
    }).finally(() => {
      this.transfer = undefined
      this.downloadOperation = undefined
    })
    return this.downloadOperation
  }

  /**
   * Install a prepared target after a separate user confirmation.
   * @param version - Exact version displayed in the confirmation, never a renderer-selected URL.
   * @param revision - Revision captured when the confirmation began; omitted uses the current target.
   * @returns Installation handoff or a recoverable preparation error.
   */
  async install(version: string, revision = this.generation): Promise<DesktopUpdateState> {
    this.assertLive()
    if (this.channel === 'develop' && this.authorizeDevelop && !await this.authorizeDevelop()) return this.current
    this.assertLive()
    if (revision !== this.generation) return this.current
    if (this.configurationError !== undefined || this.switching > 0) throw new Error('desktop update: channel selection is not ready')
    if (this.release.kind === 'checked' && this.current.phase === 'error' && this.current.failedOperation === 'install') {
      const retry = await this.download(version, revision)
      if (retry.phase !== 'ready' || revision !== this.generation || this.switching > 0 || this.disposed) return this.current
    }
    if (this.release.kind === 'handed-off' && (this.release.installer === 'stage' || this.current.phase === 'installing')) return this.current
    if (this.release.kind === 'none' || this.release.kind === 'checked' || this.downloadOperation !== undefined || version !== this.candidate) {
      throw new Error('desktop update: confirmed target is not ready')
    }
    const release = this.release
    const assertPrepared = (): void => {
      this.assertLive()
      if (this.release !== release) throw new HarnessError('desktop update: prepared installer exited', 'DESKTOP_UPDATE_STAGE_FAILED')
    }
    this.installOperation ??= Promise.resolve().then(async () => {
      this.diagnostics.begin('install', version)
      this.setState({ phase: 'installing', version })
      try {
        assertPrepared()
        const confirmed = await this.beforeRestart(assertPrepared)
        assertPrepared()
        if (!confirmed) {
          this.diagnostics.end(undefined, true)
          return this.setState({ phase: 'ready', version })
        }
        const stage = release.kind === 'downloaded' ? release.stage : undefined
        if (stage) await stage.commit()
        this.release = { kind: 'handed-off', info: release.info, installer: stage ? 'stage' : 'updater' }
        await this.diagnostics.restarting()
        if (stage) app.quit()
        else this.updater.quitAndInstall(true, true)
        return this.current
      } catch (error) {
        if (this.current.phase === 'error' && this.current.failedOperation === 'install') return this.current
        return this.setState(this.failure(error, 'install'))
      }
    }).finally(() => { this.installOperation = undefined })
    return this.installOperation
  }

  /** Remove owned listeners and prevent pending library operations from publishing into closed UI. */
  dispose(): void {
    this.disposed = true
    if (this.release.kind !== 'handed-off') this.preparation?.abort()
    this.updater.off('download-progress', this.onProgress)
    this.updater.off('update-downloaded', this.onDownloaded)
    // Pending updater promises can still emit EventEmitter errors during shutdown.
    void Promise.allSettled([this.checkOperation, this.downloadOperation, this.installOperation, this.switchTail])
      .then(() => { this.updater.off('error', this.onError) })
  }

  private watchStage(stage: WindowsUpdateStage, generation: number): void {
    void stage.closed.then((error) => {
      if (this.disposed || generation !== this.generation || this.release.kind !== 'downloaded' || this.release.stage !== stage) return
      this.release = { kind: 'checked', info: this.release.info }
      // An active restart owns host recovery and reports the failed handoff.
      if (this.installOperation === undefined) this.setState(this.failure(error, 'download', 'stage'))
    })
  }

  private get candidate(): string | undefined { return this.release.kind === 'none' ? undefined : this.release.info.version }

  private get downloaded(): boolean { return this.release.kind === 'downloaded' || this.release.kind === 'handed-off' }

  private assertLive(): void {
    if (this.disposed) throw new Error('desktop update: coordinator is disposed')
  }

  private setState(state: DesktopUpdateState): DesktopUpdateState {
    if (!this.disposed) {
      this.current = state
      this.publish(state)
    }
    return state
  }

  private failure(error: unknown, failedOperation: 'check' | 'download' | 'install', phase?: 'stage'): DesktopUpdateState {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    const verification = code === 'ERR_UPDATER_INVALID_SIGNATURE' || code === 'ERR_UPDATER_SIGNATURE_UNVERIFIABLE'
    return { phase: 'error', ...this.target(), failedOperation,
      ...this.diagnostics.fail(error, phase ?? failedOperation),
      ...(verification && { signatureFailure: code === 'ERR_UPDATER_INVALID_SIGNATURE' ? 'invalid' : 'unverified' }),
      message: error instanceof Error ? error.message : String(error),
      ...(failedOperation === 'download' ? downloadFailureDetails(error) : {}),
      ...(error instanceof DesktopUpdatePreparationError ? {
        preparationFailure: error.kind,
        ...(error.technicalDetails === undefined ? {} : { technicalDetails: error.technicalDetails }),
      } : {}) }
  }

  private target(): { version?: string } {
    return this.candidate === undefined ? {} : { version: this.candidate }
  }

  private async doCheck(): Promise<DesktopUpdateState> {
    const generation = this.generation
    this.diagnostics.begin('check')
    try {
      this.assertLive()
      if (!this.enabled()) throw new Error('desktop update: this application has no packaged update source')
      if (this.channel === 'develop' && this.authorizeDevelop) {
        const authorized = await this.authorizeDevelop()
        if (generation !== this.generation || this.disposed) return this.current
        if (!authorized) {
          this.diagnostics.end(undefined, true)
          return this.current
        }
      }
      const result = await this.updater.checkForUpdates()
      if (generation !== this.generation || this.disposed) return this.current
      if (result === null) throw new Error('desktop update: no check result was returned')
      this.cancellation = result.cancellationToken
      const version = result.updateInfo.version
      if (valid(version) === null) throw new Error('desktop update: feed version is invalid')
      this.diagnostics.end(version)
      this.release = result.isUpdateAvailable && gt(version, this.currentVersion())
        ? { kind: 'checked', info: result.updateInfo } : { kind: 'none' }
      return this.setState(this.candidate === undefined ? { phase: 'idle' } : { phase: 'available', version })
    } catch (error) {
      if (generation !== this.generation || this.disposed) return this.current
      return this.failure(error, 'check')
    }
  }
}
