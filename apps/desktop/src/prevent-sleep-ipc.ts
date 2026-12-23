/** Private channels for the main window's sleep prevention preference. */
export const PREVENT_SLEEP_IPC = {
  get: 'qingclaw-desktop:prevent-sleep-get',
  set: 'qingclaw-desktop:prevent-sleep-set',
  changed: 'qingclaw-desktop:prevent-sleep-changed',
} as const

/** Saved device preference and the latest error applying it. */
export interface DesktopPreventSleepState {
  /** Increases when the shell publishes a different state, including recovery. */
  readonly revision: number
  /** A failed read reports false until the saved choice becomes available. */
  readonly enabled: boolean
  /** Absent when the saved choice has been applied. */
  readonly error?: 'read' | 'apply'
}

/** Sleep preference exposed to the desktop application document. */
export interface DesktopPreventSleepBridge {
  /** @returns The current preference, retrying an unsuccessful read. */
  get(): Promise<DesktopPreventSleepState>
  /**
   * @param enabled - User choice to save and apply, or the saved value to retry application.
   * @returns The resulting shell state. A failed save rejects.
   */
  set(enabled: boolean): Promise<DesktopPreventSleepState>
  /**
   * @param listener - Receives preference and system request changes.
   * @returns A disposer for this window's subscription.
   */
  onChanged(listener: (state: DesktopPreventSleepState) => void): () => void
}
