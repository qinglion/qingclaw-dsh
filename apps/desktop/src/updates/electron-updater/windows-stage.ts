/** Background extraction and explicit restart handoff for per-user Windows installers. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { extname, isAbsolute } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Worker } from 'node:worker_threads'
import type { AppUpdater, NsisUpdater, UpdateInfo } from 'electron-updater'

// UTF-16 VS_VERSION_INFO string placed before the compressed NSIS payload.
const protocol = Buffer.from('DSHStageProtocol\0dsh-stage-stdio-v1\0', 'utf16le')

/** Only the process that prepared a directory can promote it. */
export interface WindowsUpdateStage {
  /** Resolves after an uncommitted installer releases the pending package. */
  readonly closed: Promise<Error>
  /** @returns Once the installer has rechecked the directory and accepted the restart. */
  commit(): Promise<void>
}

/**
 * Recheck cached binaries before executing any installer while Desktop is running.
 * @param updater - The packaged Windows updater that owns the download.
 * @param files - Paths returned by its completed download.
 * @param info - Release selected by the checked feed.
 * @param signal - Cancellation on channel retirement or ordinary exit.
 * @returns A prepared installer, or undefined for conventional installation on restart.
 */
export async function prepareWindowsStage(
  updater: AppUpdater, files: readonly string[], info: UpdateInfo, signal: AbortSignal,
): Promise<WindowsUpdateStage | undefined> {
  const [path] = files
  if (files.length !== 1 || !path || !isAbsolute(path) || extname(path).toLowerCase() !== '.exe') return
  // The pinned electron-updater 6.x declarations hide the cache and publisher settings.
  const nsis = updater as object as Pick<NsisUpdater, 'verifyUpdateCodeSignature'> & {
    configOnDisk: { value: Promise<{ publisherName?: string | string[] }> }
    downloadedUpdateHelper: {
      file: string | null
      downloadedFileInfo: { sha512: string; isAdminRightsRequired: boolean } | null
    } | null
  }
  const helper = nsis.downloadedUpdateHelper
  const target = helper?.downloadedFileInfo
  if (!target || target.isAdminRightsRequired) return
  if (helper.file !== path) throw new HarnessError('desktop update: unexpected installer path', 'DESKTOP_UPDATE_STAGE_FAILED')
  const { publisherName } = await nsis.configOnDisk.value
  if (!publisherName?.length) return
  signal.throwIfAborted()
  const file = await open(path, 'r')
  try {
    const header = Buffer.alloc(1024 * 1024)
    const { bytesRead } = await file.read(header, 0, header.length, 0)
    if (!header.subarray(0, bytesRead).includes(protocol)) return
    const hash = createHash('sha512')
    await pipeline(file.createReadStream({ start: 0 }), hash, { signal })
    const checked = Array.isArray(info.files) && info.files.some(candidate => candidate.sha512 === target.sha512)
    if (!checked || hash.digest('base64') !== target.sha512) {
      throw new HarnessError('desktop update: staged installer checksum mismatch', 'DESKTOP_UPDATE_STAGE_FAILED')
    }
  } finally {
    await file.close()
  }
  signal.throwIfAborted()
  const publishers = Array.isArray(publisherName) ? publisherName : [publisherName]
  if (await nsis.verifyUpdateCodeSignature(publishers, path) !== null) {
    throw new HarnessError('desktop update: staged installer publisher mismatch', 'DESKTOP_UPDATE_STAGE_FAILED')
  }
  signal.throwIfAborted()
  return startInstaller(path, signal)
}

function startInstaller(path: string, signal: AbortSignal): Promise<WindowsUpdateStage> {
  // CreateProcess can synchronously block the calling thread on a newly downloaded executable.
  const worker = new Worker(new URL('./windows-stage-worker.js', import.meta.url), { workerData: path })
  const prepared = Promise.withResolvers<WindowsUpdateStage>()
  const closed = Promise.withResolvers<Error>()
  let accepted: PromiseWithResolvers<void> | undefined
  let failure: Error | undefined
  let ready = false
  let committed = false
  let timer = setTimeout(() => { stop(new HarnessError('desktop update: installer preparation timed out', 'DESKTOP_UPDATE_STAGE_FAILED')) }, 10 * 60_000)

  function stop(error: Error): void {
    if (committed || failure) return
    failure = error
    clearTimeout(timer)
    // EOF cancels even when NSIS is still extracting. Wait for close before cache eviction.
    worker.postMessage('cancel')
  }

  function cancel(): void {
    if (!accepted) stop(new HarnessError('desktop update: installer preparation cancelled', 'DESKTOP_UPDATE_STAGE_FAILED'))
  }

  function commit(): Promise<void> {
    if (failure) return Promise.reject(failure)
    if (accepted) return accepted.promise
    accepted = Promise.withResolvers<void>()
    timer = setTimeout(() => { stop(new HarnessError('desktop update: installer did not acknowledge restart', 'DESKTOP_UPDATE_STAGE_FAILED')) }, 10_000)
    worker.postMessage('commit')
    return accepted.promise
  }

  signal.addEventListener('abort', cancel, { once: true })
  worker.on('error', stop)
  worker.on('message', (reply: unknown) => {
    if (failure || committed) return
    clearTimeout(timer)
    if (!ready && reply === 'R') {
      ready = true
      prepared.resolve({ closed: closed.promise, commit })
    } else if (accepted && reply === 'K') {
      committed = true
      signal.removeEventListener('abort', cancel)
      worker.unref()
      accepted.resolve()
    } else {
      stop(new HarnessError('desktop update: unexpected installer reply', 'DESKTOP_UPDATE_STAGE_FAILED'))
    }
  })
  worker.once('exit', (code) => {
    signal.removeEventListener('abort', cancel)
    clearTimeout(timer)
    if (committed) return
    failure ??= new HarnessError('desktop update: installer exited before restart (code ' + String(code) + ')', 'DESKTOP_UPDATE_STAGE_FAILED')
    closed.resolve(failure)
    if (!ready) prepared.reject(failure)
    accepted?.reject(failure)
  })
  return prepared.promise
}
