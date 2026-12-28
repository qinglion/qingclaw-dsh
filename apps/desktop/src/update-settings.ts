/** Channel-specific unlock, default, and failure policy over the shared shell settings document. */
import { appendFileSync } from 'node:fs'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { DESKTOP_SETTINGS_VERSION, DesktopSettingsFile, DesktopSettingsFileError } from './settings-file.ts'
import type { DesktopUpdateChannel } from './update-channel.ts'

/** Config generation reported on feed metadata requests; 0 denotes missing, unmigrated, or suspended settings. */
export type DesktopUpdateConfigVersion = '0' | typeof DESKTOP_SETTINGS_VERSION

/** Invalid explicit fields suspend ordinary updates; only an unlocked installation may select nightly. */
export type DesktopUpdateSettingsResult =
  | {
    kind: 'ready'
    channel: DesktopUpdateChannel
    /** Inactive preference until the same account receives a fresh invitation. */
    developFor?: string
    unlocked: boolean
    configVersion: DesktopUpdateConfigVersion
  }
  | { kind: 'error'; error: DesktopSettingsFileError }

/** No file watching; loading and explicit UI saves share shell storage and validation. */
export class DesktopUpdateSettings {
  private readonly file: DesktopSettingsFile
  readonly path: string

  /**
   * @param userData - Electron userData, independent of Host and DSH_HOME.
   * @param defaultChannel - Public channel used when the settings contain no selection.
   * @param policy - Optional distribution feed availability and legacy nightly opt-in migration.
   */
  constructor(userData: string, private readonly defaultChannel: DesktopUpdateChannel = 'stable',
    private readonly policy?: {
      readonly supportsDevelopUpdates: boolean
      readonly preserveLegacyNightly: boolean
      readonly developByAccount?: boolean
    }) {
    this.file = new DesktopSettingsFile(userData, policy?.preserveLegacyNightly)
    this.path = this.file.path
  }

  /**
   * @param channel - Parsed selection from settings or the renderer.
   * @returns Whether this distribution publishes a feed for the channel.
   */
  isChannelAvailable(channel: DesktopUpdateChannel): boolean {
    return channel !== 'develop' || this.policy?.supportsDevelopUpdates !== false
  }

  /** @returns Effective startup channel and unlock state, or an error requiring suspension; never creates a missing file. */
  async load(): Promise<DesktopUpdateSettingsResult> {
    const result = await this.file.read()
    if (result.kind === 'error') return result
    if (result.kind === 'missing') {
      const channel = this.policy?.developByAccount && this.defaultChannel === 'develop' ? 'stable' : this.defaultChannel
      return { kind: 'ready', channel, unlocked: channel === 'nightly', configVersion: '0' }
    }
    if (result.fields.channel.kind === 'invalid') return { kind: 'error', error: result.fields.channel.error }
    if (result.fields.channelUnlocked.kind === 'invalid') return { kind: 'error', error: result.fields.channelUnlocked.error }
    const configVersion: DesktopUpdateConfigVersion = result.document.version === DESKTOP_SETTINGS_VERSION
      ? DESKTOP_SETTINGS_VERSION : '0'
    const unlocked = this.defaultChannel === 'nightly' || (configVersion === DESKTOP_SETTINGS_VERSION
      && result.fields.channelUnlocked.kind === 'valid'
      && result.fields.channelUnlocked.value)
    const selected = result.fields.channel.kind === 'valid' ? result.fields.channel.value : this.defaultChannel
    if (this.policy?.developByAccount && selected !== 'nightly') {
      // Older shells also need to see a valid stable channel after a manual reinstall.
      const owner = result.document.updates?.developFor
      return { kind: 'ready', channel: 'stable', unlocked, configVersion,
        ...(selected === 'stable' && typeof owner === 'string' && /^[a-f0-9]{64}$/u.test(owner) && { developFor: owner }) }
    }
    if (!this.isChannelAvailable(selected)) return { kind: 'error',
      error: new DesktopSettingsFileError({ kind: 'invalid', reason: 'field', field: 'channel' }, this.path) }
    const channel: DesktopUpdateChannel = selected === 'nightly' && !unlocked ? 'stable' : selected
    return { kind: 'ready', channel, unlocked, configVersion }
  }

  /**
   * Persist the selected channel and effective nightly unlock state while preserving other fields.
   * @param channel - Validated UI selection.
   * @param unlocked - Effective nightly eligibility, including an explicitly confirmed unlock.
   * @param developFor - Current invited account's local preference key when selecting development.
   * @returns After a confirmed write, including logged lock-release failures.
   * Uncertain writes reject without retry; diagnostics are appended to settings.json.save.jsonl.
   */
  async save(channel: DesktopUpdateChannel, unlocked: boolean, developFor?: string): Promise<void> {
    const scoped = this.policy?.developByAccount === true
    if (scoped && channel === 'develop' && !developFor) {
      throw new HarnessError('desktop update: account required', 'DESKTOP_UPDATE_INVITATION_REQUIRED')
    }
    const selection = {
      channel: scoped && channel === 'develop' ? 'stable' as const : channel,
      channelUnlocked: unlocked,
      ...(scoped && { developFor: channel === 'develop' ? developFor : undefined }),
    }
    try { await this.file.saveUpdates(selection) } catch (error) {
      if (!(error instanceof DesktopSettingsFileError) || error.problem.kind !== 'write') throw error
      const entry = {
        time: new Date().toISOString(),
        event: 'settings-save-failed',
        effect: error.problem.effect,
        path: this.path,
        reason: error.cause instanceof Error ? error.cause.message : String(error.cause),
      }
      try { appendFileSync(`${this.path}.save.jsonl`, `${JSON.stringify(entry)}\n`, { mode: 0o600, flush: true }) } catch (logError) {
        console.error('desktop settings: could not persist save warning', entry, logError)
      }
      if (error.problem.effect !== 'written') throw error
    }
  }
}
