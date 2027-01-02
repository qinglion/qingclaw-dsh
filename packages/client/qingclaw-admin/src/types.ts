/** Maximum number of accounts the website accepts per private listing. */
export const MAX_TESTERS = 500

/** Website roles available to account administrators. */
export type QingClawUserRole = 'user' | 'creator' | 'admin'

/** Account identity and role shown in user management. */
export interface QingClawUser {
  readonly id: number
  readonly name: string | null
  readonly email: string
  readonly role: QingClawUserRole
  readonly created_at: string
}

/** Account identity the website shows to administrators reviewing a private listing. */
export type PluginTester = Pick<QingClawUser, 'id' | 'name' | 'email'>

/** A complete replacement for the selected listing’s audience. Public releases clear the tester list. */
export interface PluginAudience {
  readonly audience: 'all' | 'selected'
  readonly tester_ids: readonly number[]
}

/** Listing review and publication state for one package version. */
export interface PluginPublication {
  readonly id: number
  readonly package_name: string
  readonly title: string
  readonly version: string
  readonly resource_type: 'plugin' | 'skill'
  readonly state: 'pending' | 'publishing' | 'published' | 'failed' | 'rejected' | 'delisted' | 'superseded'
  /** True when a private update can be listed alongside the public version. */
  readonly version_audience?: boolean
  /** Older websites omit the audience and support ordinary listing approval only. */
  readonly audience?: PluginAudience['audience']
  readonly testers?: readonly PluginTester[]
  readonly submitted_by?: { readonly id: number; readonly name: string | null; readonly role: QingClawUserRole }
  readonly listing_blocked_by_version?: boolean
  readonly current?: boolean
  readonly submitted_at?: string
  readonly published_at?: string
  readonly error?: string
}

/** One publisher change scoped to the current package and owner. */
export interface CollaboratorChange {
  readonly package_name: string
  readonly owner_id: number
  readonly user_id: number
  readonly operation: 'add' | 'remove'
}

/** Private registry inventory with its owner and listed versions. */
export interface RegistryPackage {
  readonly package_name: string
  readonly owner_id: number | null
  /** Older websites omit this list and do not support collaborator changes. */
  readonly collaborator_ids?: readonly number[]
  readonly collaborators?: ReadonlyArray<Pick<QingClawUser, 'id' | 'name'>>
  readonly current_market_version?: string | null
  readonly highest_market_version?: string | null
  readonly latest_version: string | null
  readonly description: string
  readonly versions: ReadonlyArray<{
    readonly version: string
    readonly listing_blocked_by_version?: boolean
    readonly published_at: string | null
  }>
}

/** Request to assign an existing registry package to an account. */
export interface RegistryPackageClaim {
  readonly id: number
  readonly package_name: string
  readonly state: string
  readonly created_at: string
  readonly requester: { readonly id: number; readonly name: string | null; readonly email: string; readonly role: QingClawUserRole }
  readonly latest?: string | null
  readonly versions?: readonly string[]
  readonly maintainers?: readonly string[]
}

/** Owner-peer HTTP route for administration requests. */
export const CONTROL_PATH = '/api/qingclaw-market/manage'
