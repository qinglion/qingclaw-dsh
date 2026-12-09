/** Menu contribution options shared by the Host and Client. */
import type { Volatile } from '@deepseek-ai/cordis'

/** Desktop and Web options for menu contributions. */
export interface EntryCustomizationConfig {
  /** Whether to contribute the left sidebar’s More menu rows. */
  showSidebarMenu: Volatile<boolean>
}
