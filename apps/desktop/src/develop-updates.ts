/** Keep the local development preference separate from a current account invitation. */
export class DesktopDevelopUpdates {
  private read: (() => Promise<string | undefined>) | undefined
  private pending: Promise<boolean> | undefined
  private invited: string | undefined

  /** @param preference - Local preference key from settings. It cannot grant access. */
  constructor(private preference?: string) {}

  /** A bound reader remains valid across usage-only snapshots for the same login. */
  get connected(): boolean { return this.read !== undefined }

  /** Current account's preference key, absent until a successful profile read. */
  get account(): string | undefined { return this.invited }

  /** Whether the verified account is the one that opted into development updates. */
  get selected(): boolean { return this.invited !== undefined && this.invited === this.preference }

  /**
   * Invalidate outstanding checks on a credential transition or Host replacement.
   * @param read - Fresh account query for this login. Omit on sign-out.
   */
  bind(read?: () => Promise<string | undefined>): void {
    this.read = read
    this.invited = undefined
    this.pending = undefined
  }

  /** @param account - Preference confirmed by a settings write, or undefined for another channel. */
  remember(account?: string): void { this.preference = account }

  /** @returns Whether this result still belongs to the active login, even when access was denied. */
  refresh(): Promise<boolean> {
    if (this.pending !== undefined) return this.pending
    const read = this.read
    if (read === undefined) return Promise.resolve(false)
    const request = Promise.resolve().then(read).catch(() => undefined).then((account) => {
      if (this.pending !== request) return false
      this.pending = undefined
      this.invited = account
      return true
    })
    this.pending = request
    return request
  }
}
