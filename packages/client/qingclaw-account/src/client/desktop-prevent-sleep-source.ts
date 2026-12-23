/** Desktop preference shared across Settings mounts and refreshed by the shell. */
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'

/** Versioned preference published by the Desktop preload. */
export interface DesktopPreventSleepState {
  readonly revision: number
  readonly enabled: boolean
  readonly error?: 'read' | 'apply'
}

/** The isolated sleep controls available with Desktop protocol 1. */
export interface DesktopPreventSleepBridge {
  /** @returns The current choice, retrying a failed read. */
  get(): Promise<DesktopPreventSleepState>
  /** @param enabled - Choice to save or reapply. @returns The confirmed preference and its application status. */
  set(enabled: boolean): Promise<DesktopPreventSleepState>
  /** @param listener - Observer of shell changes. @returns Removes this window's observer. */
  onChanged(listener: (state: DesktopPreventSleepState) => void): () => void
}

interface SleepSnapshot {
  readonly state: DesktopPreventSleepState | undefined
  readonly pending: boolean
  /** Unconfirmed change retained only for an explicit retry. */
  readonly unsaved?: boolean
}

/** Subscribe before reading so a late IPC reply cannot overwrite a newer shell notification. */
export class DesktopPreventSleepSource {
  private snapshot: SleepSnapshot = { state: undefined, pending: false }
  private readonly changes = new EventTarget()
  /** The switch always displays the last confirmed value. */
  readonly store: HostObservable<SleepSnapshot> = {
    getSnapshot: () => this.snapshot,
    subscribe: (listener) => {
      this.changes.addEventListener('change', listener)
      return () => { this.changes.removeEventListener('change', listener) }
    },
  }
  private live = true
  private readonly unsubscribe: () => void

  /** @param bridge - The isolated Desktop power preference API. */
  constructor(private readonly bridge: DesktopPreventSleepBridge) {
    this.unsubscribe = bridge.onChanged((state) => {
      const current = this.snapshot
      if (current.state && current.state.revision >= state.revision) return
      this.publish({ state, pending: current.pending })
    })
    void this.request()
  }

  /**
   * Keep the switch on its last confirmed value while the desktop processes a request.
   * @param enabled - A choice to commit, omitted to read the preference.
   * @returns After the shell settles or reports a recoverable failure.
   */
  async request(enabled?: boolean): Promise<void> {
    const previous = this.snapshot
    if (!this.live || previous.pending) return
    this.publish({ ...previous, pending: true })
    let reply: DesktopPreventSleepState
    try {
      reply = enabled === undefined ? await this.bridge.get() : await this.bridge.set(enabled)
    } catch (_error) {
      const { state } = this.snapshot
      this.publish({
        state, pending: false, ...(enabled !== undefined && state === previous.state ? { unsaved: enabled } : {}),
      })
      return
    }
    const current = this.snapshot.state
    this.publish({ state: current && current.revision > reply.revision ? current : reply, pending: false })
  }

  private publish(snapshot: SleepSnapshot): void {
    if (!this.live) return
    this.snapshot = snapshot
    this.changes.dispatchEvent(new Event('change'))
  }

  /** Detach the subscription and ignore late IPC results after plugin unload. */
  dispose(): void { this.live = false; this.unsubscribe() }
}
