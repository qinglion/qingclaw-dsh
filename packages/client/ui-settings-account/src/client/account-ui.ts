/** Account state and presentation extension points shared with client plugins. */
import type { AccountClientMetadata, AccountProfile, AccountUserId, AccountView } from '@deepseek-ai/dsh-deepseek-account/types'
import type { PlatformPage, PlatformPageExit } from './platform-pages.ts'

/** Latest account-stream availability, without notification state. */
export interface AccountUiState {
  readonly view: AccountView | undefined
  readonly failed: boolean
}

/** Read the account stream already owned by the account settings plugin. */
export interface AccountUi {
  /** Read the current state from the existing account snapshot.
   * @returns the latest account state.
   */
  getSnapshot(): AccountUiState
  /** Build metadata for one account request.
   * @param locale - requested language.
   * @returns this client's version, language, and timezone.
   */
  clientMetadata(locale: string): AccountClientMetadata
  /**
   * Bind an extension to one identified account for as long as its role is allowed.
   * Older hosts cannot supply role bindings. Leave privileged surfaces unmounted there.
   * @param roles - profile roles that can mount the extension.
   * @param attach - mount for this user and return cleanup. Its signal aborts before cleanup.
   * @returns release the extension and stop observing profiles.
   */
  readonly whenRole?: (
    roles: readonly NonNullable<AccountProfile['role']>[],
    attach: (userId: AccountUserId, signal: AbortSignal) => () => void,
  ) => () => void
  /**
   * Show one Platform page in this feature's single native host, so a plugin can
   * send the viewer to the deployment's website without leaving the application.
   * Absent on a host without the native bridge; callers then have no in-app page.
   * @param page - Platform destination to show.
   * @param onClose - runs at most once with the reason the page stopped being live.
   * @returns release for this request; releasing never runs `onClose`.
   */
  readonly openPlatformPage?: (
    page: PlatformPage,
    onClose: (reason: PlatformPageExit) => void,
  ) => () => void
}

/**
 * Share the account settings profile read with role-gated extensions. Only the
 * current identity is retained so a plugin loaded after sign-in can mount immediately.
 * @returns the subscription service and its owner's profile update hook.
 */
export function createRoleBindings(): {
  whenRole: NonNullable<AccountUi['whenRole']>
  update(profile?: AccountProfile): void
} {
  const listeners = new Set<() => void>()
  let identity: { id: AccountUserId; role: NonNullable<AccountProfile['role']> } | undefined
  const whenRole: NonNullable<AccountUi['whenRole']> = (roles, attach) => {
    let active: { id: AccountUserId; controller: AbortController; release: () => void } | undefined
    const clear = (): void => {
      const previous = active
      active = undefined
      previous?.controller.abort()
      previous?.release()
    }
    const sync = (): void => {
      if (!identity || !roles.includes(identity.role)) { clear(); return }
      if (identity.id === active?.id) return
      clear()
      const { id } = identity
      const controller = new AbortController()
      active = { id, controller, release: attach(id, controller.signal) }
    }
    sync()
    listeners.add(sync)
    return () => { listeners.delete(sync); clear() }
  }
  const update = (profile?: AccountProfile): void => {
    identity = profile?.id && profile.role ? { id: profile.id, role: profile.role } : undefined
    for (const listener of listeners) {
      try { listener() }
      catch (error) { console.error('[deepseek-account] role extension failed', error) }
    }
  }
  return { whenRole, update }
}

/** Account presentation facts supplied to its notification extension. */
export interface AccountNotificationsOwnerProps {
  /** Whether a signed-in account can display notifications outside onboarding. */
  active: boolean
  /** Open the account section in the existing settings shell. */
  openAccount: () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context { accountUi: AccountUi }
  interface Events {
    /** Account stream update or loss of access. @mode parallel
     * @param state - latest account state.
     * @param reset - whether account availability, credentials, or the connection lifetime changed.
     */
    'account-ui/change'(state: AccountUiState, reset: boolean): void
    /** Explicit account refresh from Settings or a returned Platform page. @mode parallel */
    'account-ui/refresh'(): Promise<void>
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    /** Notifications in the row above the account launcher; the contribution owns its markup and lifecycle. */
    'settings.launcher.notifications': { kind: 'single'; scope: 'root'; owner: AccountNotificationsOwnerProps }
  }
}
