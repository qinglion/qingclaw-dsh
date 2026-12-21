/** Only structured diagnostic facts can accompany a user-entered description. */
import { z } from 'zod'

/** Exact owner-only Host endpoint for local preview and explicit submission. */
export const feedbackPath = '/api/qingclaw-feedback'
/** Limit enforced at the form, Host and website. */
export const descriptionLimit = 2000

const version = z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc|dev|nightly|preview)(?:\.\d{1,10}){0,6})?$/u).or(z.literal('unknown'))
const errorCode = z.enum([
  'OFFLINE', 'UNHANDLED_ERROR', 'UNHANDLED_REJECTION', 'DISCONNECTED',
  'EACCES', 'EPERM', 'ENOSPC', 'EBUSY', 'EIO', 'EROFS', 'ENOENT', 'EMFILE', 'ENOTDIR', 'EEXIST',
  'EINVAL', 'ENOMEM', 'ENFILE', 'EAGAIN', 'TRANSPORT', 'TIMEOUT', 'SERVER', 'INVALID_RESPONSE', 'TOOL_TIMEOUT',
  'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED', 'EADDRINUSE',
  'ERR_INTERNET_DISCONNECTED', 'ERR_CONNECTION_RESET', 'ERR_CONNECTION_CLOSED', 'ERR_NAME_NOT_RESOLVED',
  'ERR_CONNECTION_TIMED_OUT', 'ERR_UPDATER_INVALID_SIGNATURE', 'ERR_UPDATER_SIGNATURE_UNVERIFIABLE',
  'ERR_UPDATER_CHECKSUM_MISMATCH', 'ERR_CHECKSUM_MISMATCH', 'ERR_UPDATER_INVALID_UPDATE_INFO',
  'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND', 'ERR_UPDATER_NO_FILES_PROVIDED', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
  'DESKTOP_UPDATE_STAGE_FAILED', 'RESTART_VERSION_MISMATCH', 'ABORT_ERR', 'UNCLASSIFIED',
  'management-required', 'unaddressable', 'unknown-plugin', 'invalid-spec', 'already-installed', 'ambiguous-install',
  'not-bundle', 'not-removable', 'stop-profile', 'bundle-in-use', 'stale-approval', 'incompatible-version',
  'unsupported-platform', 'unexpected-package', 'operation-error',
])
const phase = z.enum([
  'connection', 'unhandled', 'render', 'start', 'ready', 'main', 'renderer', 'web-boot', 'host', 'check', 'download', 'verify', 'reverify', 'inspect', 'stage',
  'install', 'restart', 'enable', 'remove', 'ocr', 'network', 'configuration',
])
const category = z.enum(['runtime', 'update', 'startup', 'crash', 'plugin', 'ocr', 'network'])
const outcome = z.enum(['started', 'succeeded', 'failed', 'cancelled'])

/** Projection shared by the local preview, submission and Host transport. */
export const diagnosticEventSchema = z.strictObject({
  at: z.int().nonnegative().max(8640000000000000),
  category, phase, outcome,
  error_code: errorCode.optional(),
  duration_ms: z.int().nonnegative().optional(),
  exit_code: z.int().min(-2147483648).max(4294967295).optional(),
  version: version.optional(),
  target_version: version.optional(),
  operation_id: z.uuidv4().optional(),
})

/** No free text, paths, session identifiers or device identifiers. */
export const diagnosticsSchema = z.strictObject({
  version,
  platform: z.enum(['darwin', 'win32', 'linux', 'unknown']),
  arch: z.enum(['x64', 'arm64', 'ia32', 'arm', 'riscv64', 'unknown']),
  events: z.array(diagnosticEventSchema).max(30),
})

/** The renderer reports only an error kind. The Host assigns timestamps and batch IDs. */
export const rendererFailure = z.strictObject({
  error_code: z.enum(['OFFLINE', 'UNHANDLED_ERROR', 'UNHANDLED_REJECTION']),
})

/** Every retry of the same draft uses its original submission ID and preview. */
export const submissionSchema = z.strictObject({
  submission_id: z.uuidv4().toLowerCase(),
  category: z.enum(['bug', 'suggestion', 'other']),
  description: z.string().trim().min(1).max(descriptionLimit).refine(value => !value.includes('\0')),
  diagnostics: diagnosticsSchema.optional(),
})

/** One local observation, after discarding any unclassified details. */
export type DiagnosticEvent = z.infer<typeof diagnosticEventSchema>
/** Snapshot visible to the submitter. */
export type Diagnostics = z.infer<typeof diagnosticsSchema>
/** Complete body of a single feedback request. */
export type Submission = z.infer<typeof submissionSchema>

/** A separate owner route controls one explicitly authorized session tree. */
export const archivePath = '/api/qingclaw-session-archive'
/** Starting a share requires acknowledging the scope and the current session ID. */
export const archiveCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('start'), session_id: z.string().min(1).max(2048), consent: z.literal('session-v1') }),
  z.strictObject({ action: z.literal('stop'), ref: z.uuidv4() }),
  z.strictObject({ action: z.literal('status') }),
])
/** A receipt is published only after the website confirms a complete ZIP. */
export const archiveView = z.union([
  z.strictObject({ state: z.literal('inactive') }),
  z.strictObject({
    state: z.enum(['uploading', 'synced', 'partial', 'retrying', 'oversize', 'rejected']),
    session_id: z.string(), ref: z.uuidv4(), receipt: z.uuidv4().optional(),
  }),
])
/** User command from the local feedback dialog. */
export type ArchiveCommand = z.infer<typeof archiveCommand>
/** Safe share state for the owner of the connected instance. */
export type ArchiveView = z.infer<typeof archiveView>
