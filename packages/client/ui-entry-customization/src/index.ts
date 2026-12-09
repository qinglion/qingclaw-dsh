/** Host configuration for the browser entry-customization plugin. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { EntryCustomizationConfig } from './types.ts'

/** Presentation options synced to the browser. */
export type Config = EntryCustomizationConfig

/** Validate the presentation options supplied by the distribution or profile. */
export const Config = z.object({
  showSidebarMenu: z.boolean().default(true).volatile(),
})

/**
 * Publish the validated options to the browser through synced config.
 * @param _ctx - Host context; unused.
 * @param _config - validated presentation options.
 */
export function apply(_ctx: Context, _config: Config): void {}
