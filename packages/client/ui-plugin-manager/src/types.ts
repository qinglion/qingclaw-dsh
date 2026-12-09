/** Configuration shared by the plugin manager's Host and Client. */

import type { Volatile } from '@deepseek-ai/cordis'

/** Registry probing and plugin manager presentation policy. */
export interface PluginManagerConfig {
  /** Whether to show the Plugins sidebar entry and official sections on the main list. */
  showOfficialEntry: Volatile<boolean>
  /** Whether the dialog can compare the public npm registries. */
  registryProbeEnabled: boolean
  /** Deadline for the parallel HTTPS probes, including response cleanup. */
  registryProbeTimeoutMs: number
  /** Lifetime of a winning registry or unavailable result. */
  registryProbeCacheTtlMs: number
}
