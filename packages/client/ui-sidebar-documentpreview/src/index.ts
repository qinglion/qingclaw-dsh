/** Preview configuration and authenticated media playback for the browser. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import z from '@deepseek-ai/schemastery'
import { EXCEL_DEFAULTS, OFFICE_DEFAULTS } from './defaults.ts'
import { WORKSPACE_MEDIA_PATH } from './media.ts'
import { serveMedia } from './media-route.ts'
import type { DocumentPreviewConfig, ExcelLimits, OfficeLimits } from './types.ts'

/** Preview limits synced to the browser. */
export type Config = DocumentPreviewConfig

/** Deployment limits synced to the browser, which applies them when the plugin activates. */
export const Config: z<{ office?: Partial<OfficeLimits>; excel?: Partial<ExcelLimits>; newFilePreview?: boolean }, Config> = z.object({
  office: z.object({
    maxCachedEntries: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(OFFICE_DEFAULTS.maxCachedEntries),
    maxCachedBytes: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(OFFICE_DEFAULTS.maxCachedBytes),
    maxPending: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(OFFICE_DEFAULTS.maxPending),
    maxReaders: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(OFFICE_DEFAULTS.maxReaders),
  }).default({}).volatile(),
  excel: z.object({
    maxBytes: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(EXCEL_DEFAULTS.maxBytes),
    maxCells: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(EXCEL_DEFAULTS.maxCells),
    timeoutMs: z.natural().min(1).max(2_147_483_647).default(EXCEL_DEFAULTS.timeoutMs),
  }).default({}).volatile(),
  newFilePreview: z.boolean().default(false).volatile(),
})

/**
 * Register media streaming when the application supplies the shared HTTP carrier and workspace.
 * @param ctx - Host plugin lifetime and application services.
 * @param _config - Validated limits synced to the browser.
 */
export function apply(ctx: Context, _config: Config): void {
  ctx.inject(['connection', 'workspaceFiles'], (scope) => {
    const lifetime = new AbortController()
    scope.effect(() => () => { lifetime.abort() })
    scope.connection.fetch.register({
      path: WORKSPACE_MEDIA_PATH,
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: request => serveMedia(scope.workspaceFiles, request, lifetime.signal),
    })
  })
}
