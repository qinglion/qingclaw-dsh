/** QingClaw short-token authentication, model discovery, and model gating. */
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { symbols, type Context } from '@deepseek-ai/cordis'
import { APP_IDENTITY, attributionHeaders, LlmError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import type { ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-working-directory'
import {
  catalogModelInfo, createModelListingCache, registerListedProvider, listedRate, refuseListedModel,
  resolveAdapterOptions, resolveListedCatalog,
} from '@deepseek-ai/dsh-llm-deepseek'
import type {
  ListedCatalog, ListingEntry, ListingView, ModelListing, ResolvedDeepSeekOptions,
} from '@deepseek-ai/dsh-llm-deepseek'
import { listedPricing } from './listed-pricing.ts'
import { BillingContext } from './billing-context.ts'
import { registerAccountAdapter } from './gateway-adapter.ts'
import { Config, plainOptions, resolveOptions } from './config.ts'
import { MediaArgumentError, type MediaKind } from './media.ts'
import { argumentFields, readMediaArgs, toolProperties } from './media-capabilities.ts'
import { mediaDiscovery, type MediaBinding } from './media-discovery.ts'
import { mediaInput, resolveMedia } from './media-input.ts'
import { fileSpeech, MAX_RECORDING_BYTES } from './file-speech.ts'
import { recognitionOptions } from './recognition-capabilities.ts'
import { readSpeechWindow } from './local-wave.ts'
import { segmentedSpeech, speechWindow, type SpeechFileArgs } from './segmented-speech.ts'
import { gatewayTool } from './gateway-tools.ts'
import { fetchPdfReceipt, recoveryHeader } from './ocr-receipt.ts'
import { AccountRequestQueue } from './account-request-queue.ts'
import { imageResults } from './image-batch.ts'
import { withMediaLogin, type MediaLogin } from './media-login.ts'
import { gatewayMedia, legacyVideoStatus } from './gateway-media.ts'
import { generationsPath, websiteMedia } from './website-media.ts'
import { validMediaId, checkMediaDestination, mediaOutputProperties, mediaReceipt, type MediaOutput, type MediaWorkspace } from './media-save.ts'
import { DEFAULT_MEDIA_OUTPUT_DIRECTORY } from './media-output-path.ts'
import { installQuotaCheck } from './quota-status.ts'
import { documentFiles, mediaFiles } from './saved-files.ts'
import { ModelKeyCache, sessionKey } from './model-key.ts'
import { ModelTokenCache } from './model-token.ts'
import { recoverRequest, waitForRequest } from './network-recovery.ts'
import { installOcrPolicy } from './ocr-policy.ts'
import { resumeScope } from './ocr-resume.ts'
import { approveLegacyUpload } from './ocr-upgrade.ts'
import { OcrTrace } from './ocr-run.ts'
import { installOcrSettings } from './ocr-settings.ts'
import { installSearchObservations } from './search-observations.ts'
import { installOcrDiagnostics } from './ocr-diagnostics.ts'
import { documentInput, type PdfDispatch } from './pdf-batches.ts'
import { DocumentReader, type DocumentArgs } from './document-reader.ts'
import { formatOcrPreview, prepareOcrOutput } from './ocr-output.ts'
import { installQueuedLogin } from './queued-login.ts'
import { installTurnUsageRefresh } from './turn-usage.ts'
import { installRetryBudget } from './retry-budget.ts'
import { installUsageReport } from './usage-report.ts'
import { QingclawWebTools } from './web-tools.ts'
import type { WebFetchProvider, WebSearchProvider } from '@deepseek-ai/dsh-web'

export { Config, plainOptions, resolveOptions } from './config.ts'
export const name = 'llm-qingclaw-account'
export const inject = ['llm', 'deepseekAccount']

const PROVIDER = 'deepseek-account'
const LOG_TAG = '[llm-qingclaw-account]'
const MODEL_TOKEN_HEADER = 'x-dsh-auth-token'
const IMAGE_BATCH_TIMEOUT_MS = 180_000

/** Protocol settings plus the catalog resolved for the same operation. */
interface AccountConnection extends ResolvedDeepSeekOptions {
  readonly catalog: ListedCatalog
  readonly videoModels: ReadonlySet<string>
}

type FileToolExecution = Pick<ToolExecution, 'agent' | 'signal'> & Partial<Pick<ToolExecution, 'callId'>>

/** Give a replayed tool call the same gateway billing key, including each image in a batch. */
function mediaRequestId(exec: FileToolExecution | undefined, index = 0): string {
  return exec?.agent && exec.callId
    ? createHash('sha256').update(JSON.stringify([exec.agent.session.id, exec.callId, index])).digest('hex')
    : createHash('sha256').update(randomUUID()).digest('hex')
}

/** A whole positive token count the catalog declares; anything else declares nothing. */
function listedCapacity(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

async function requestQingclawListing(
  url: string,
  credential: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<ModelListing> {
  const requestedAt = Date.now()
  const headers = new Headers(attributionHeaders())
  for (const [name, value] of Object.entries(credential)) headers.set(name, value)
  headers.set('accept', 'application/json')
  let response: Response
  try {
    response = await fetch(url, { headers, signal, redirect: 'error' })
  } catch (error) {
    throw new LlmError(`could not reach ${url}`, 'TRANSPORT', { cause: error })
  }
  if (!response.ok) {
    throw new LlmError(`${url} answered HTTP ${response.status}`, `HTTP_${response.status}`, { status: response.status })
  }
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    throw new LlmError(`${url} returned invalid JSON`, 'INVALID_RESPONSE', { cause: error })
  }
  const data: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'data') : undefined
  if (!Array.isArray(data)) throw new LlmError('Model listing has no data array.', 'INVALID_RESPONSE')
  const rows: readonly unknown[] = data
  const seen = new Set<string>()
  const entries: ListingEntry[] = []
  let skipped = 0
  for (const item of rows) {
    if (typeof item !== 'object' || item === null) { skipped += 1; continue }
    const id: unknown = Reflect.get(item, 'id')
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) { skipped += 1; continue }
    seen.add(id)
    const rawName: unknown = Reflect.get(item, 'name')
    const name = typeof rawName === 'string' ? rawName.trim() : ''
    const isDefault = Reflect.get(item, 'default') === true
    const rawModalities: unknown = Reflect.get(item, 'input_modalities')
    const inputModalities = Array.isArray(rawModalities)
      ? [...new Set(rawModalities.filter((value): value is 'text' | 'image' | 'video' =>
        value === 'text' || value === 'image' || (value === 'video' && rawModalities.includes('image'))))]
      : []
    const quote = listedPricing(Reflect.get(item, 'pricing'), listedRate(Reflect.get(item, 'rate')), requestedAt)
    // The website passes each gateway card's capacity through, so a request's
    // output and the whole context follow the model actually served. A model
    // the card declares nothing for keeps the route's own budget.
    const maxOutputTokens = listedCapacity(Reflect.get(item, 'max_output_tokens'))
    const contextWindow = listedCapacity(Reflect.get(item, 'context_window'))
    entries.push({
      id,
      ...(name ? { name } : {}),
      ...(isDefault ? { default: true } : {}),
      ...quote,
      requirement: { kind: 'none' },
      capabilities: {
        usable: true,
        facts: {
          inputModalities: inputModalities.length > 0 ? inputModalities : ['text'],
          ...(contextWindow === undefined ? {} : { contextWindow }),
          ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
        },
      },
    })
  }
  // The website can explicitly withdraw every model. Malformed rows do not clear a working listing.
  if (rows.length && !entries.length) throw new LlmError('Model listing has no usable IDs.', 'INVALID_RESPONSE')
  return { entries, skipped }
}

export function apply(ctx: Context, config: Config): void {
  const environment = launchEnvironmentOf(ctx)
  const settings = () => resolveOptions(plainOptions(config), environment)
  const { maxSubagentStreams, maxConcurrentImages, imageReadBatchSize, imageReadPreviewBytes } = settings()
  const billing = new BillingContext(ctx)
  installTurnUsageRefresh(ctx, PROVIDER, (session, account) => {
    billing.captureTurnLogin(session, account, settings().modelTokenTimeoutMs)
  })
  installQueuedLogin(ctx, PROVIDER, billing, () => settings().modelTokenTimeoutMs)
  installRetryBudget(ctx, PROVIDER, billing)
  installUsageReport(ctx, PROVIDER, billing)
  const tokens = new ModelTokenCache({
    account: ctx.deepseekAccount,
    rejectUrl: () => settings().protocol.baseURL,
    timeoutMs: () => settings().modelTokenTimeoutMs,
  })
  const keys = new ModelKeyCache({ account: ctx.deepseekAccount, timeoutMs: () => settings().modelTokenTimeoutMs })
  installQuotaCheck(ctx, keys, settings)
  const documents = new DocumentReader()
  const enabled = installOcrSettings(ctx, ctx.fiber.entry?.options.id ?? name, () => config.ocrDiagnostics.get())
  const beginOcr = installOcrDiagnostics(ctx, enabled)
  const resolvePolicy = installOcrPolicy(ctx, config.ocrCloudTimeoutMs)
  const previousCapabilities = (config.ocrPreviousCapabilities ?? []).map(({ model, version }) => JSON.stringify([model, version]))
  const runtime = environment.getFrom('DSH_PRIMARY_RUNTIME', ['process'])?.value
  ctx.effect(() => () => Promise.all([tokens.dispose(), keys.dispose(), documents.dispose()]), 'llm-qingclaw-account: credential caches')
  let readEpoch = 0
  ctx.on('deepseek-account/signed-out', () => { readEpoch++; tokens.clear(); keys.clear(); documents.clear() })
  const bindRead = async () => {
    // Capture the grant before opening the file. The account can change
    // without an explicit sign-out while a read or a response is pending.
    const epoch = readEpoch
    const session = await ctx.deepseekAccount.getPlatformSession()
    const original = session ? sessionKey(session) : null
    return {
      login: session ? { origin: session.origin, token: session.token } : null,
      identity: original === null ? null : createHash('sha256').update(original).digest('hex'),
      original,
      async check(signal?: AbortSignal): Promise<void> {
        const active = await waitForRequest(ctx.deepseekAccount.getPlatformSession(), signal)
        if (epoch !== readEpoch || (active ? sessionKey(active) : null) !== original) {
          throw new LlmError('QingClaw account changed during file recognition.', 'ABORTED')
        }
      },
    }
  }

  const webRegistry = ctx.get('web') as {
    registerSearchProvider(provider: WebSearchProvider): () => void
    registerFetchProvider(provider: WebFetchProvider): () => void
  } | undefined
  if (webRegistry !== undefined) {
    const webTools = new QingclawWebTools({
      observeSearch: installSearchObservations(ctx),
      billing,
      keys,
      tokens,
      baseURL: () => settings().protocol.baseURL,
    })
    ctx.effect(() => {
      const dispose = [webRegistry.registerSearchProvider(webTools), webRegistry.registerFetchProvider(webTools)]
      return () => { for (const remove of dispose) remove() }
    }, 'llm-qingclaw-account: web retrieval')
  }

  // The website owns the available model IDs, their display names, order and default.
  const supportedFor = (view: ListingView) => resolveAdapterOptions({
    models: (view.listing?.entries ?? []).map(entry => ({ id: entry.id })),
  }).models
  const owners = new WeakMap<ModelListing, { url: string; identity: symbol }>()
  // The website can reissue the same JWT after a new device login. Include
  // a local login scope in the cache key, never in the request headers.
  const scopes = new WeakMap<symbol, string>()
  const requests = new WeakMap<Readonly<Record<string, string>>, symbol>()
  const catalog = createModelListingCache(ctx, name, PROVIDER, {
    settings: () => settings().catalog,
    credential: async () => {
      const grant = await tokens.resolveWithOrigin()
      if (!grant) return undefined
      const headers = { [MODEL_TOKEN_HEADER]: `Bearer ${grant.token}` }
      const scope = scopes.get(grant.identity) ?? randomUUID()
      scopes.set(grant.identity, scope)
      requests.set(headers, grant.identity)
      return { headers, credentialHeaders: { ...headers, 'x-qingclaw-listing-scope': scope } }
    },
    load: async (url, credential, signal) => {
      const identity = requests.get(credential)
      if (!identity) throw new LlmError('Model listing login is unavailable.', 'ABORTED')
      try {
        const listing = await requestQingclawListing(url, credential, signal)
        if (!await waitForRequest(tokens.ownsListing(identity), signal)) {
          throw new LlmError('QingClaw account changed during model listing.', 'ABORTED')
        }
        owners.set(listing, { url, identity })
        return listing
      } catch (error) {
        if (error instanceof LlmError && error.failure.status === 401 && !signal.aborted) {
          const rejected = credential[MODEL_TOKEN_HEADER]
          if (rejected?.startsWith('Bearer ')) tokens.reject(rejected.slice('Bearer '.length), identity)
        }
        throw error
      }
    },
  })
  // Listing resolution runs before the agent's transport retry loop. During a
  // temporary exchange outage keep only known metadata. Inference still needs
  // its own current gateway key and the usual model admission checks.
  const accountView = async (signal?: AbortSignal): Promise<ListingView> => {
    signal?.throwIfAborted()
    const config = settings().catalog
    try {
      return await waitForRequest(catalog.view(config, signal), signal)
    } catch (error) {
      signal?.throwIfAborted()
      if (!(error instanceof LlmError) || !['TRANSPORT', 'SERVER', 'TIMEOUT'].includes(error.code)) throw error
      const previous = catalog.current()
      const owner = previous.listing && owners.get(previous.listing)
      if (owner?.url !== config.url || !await waitForRequest(tokens.ownsListing(owner.identity), signal)) throw error
      return previous
    }
  }
  let loggedListing: ModelListing | undefined
  let pendingDefault: { owner: object; model: string } | undefined
  const connectionOf = (view: ListingView): AccountConnection => {
    const resolved = settings()
    const videoModels = new Set(view.listing?.entries.filter(entry =>
      entry.capabilities.usable && entry.capabilities.facts.inputModalities.includes('video')).map(entry => entry.id))
    const result = resolveListedCatalog({
      listing: view.listing?.entries,
      supported: supportedFor(view),
      overrides: resolved.modelOverrides,
      routeMaxTokens: resolved.protocol.maxTokens,
      clientVersion: APP_IDENTITY.version,
    })
    return { ...resolved.protocol, models: result.resolution, catalog: result, videoModels }
  }

  // Synchronous token and image estimates read the catalog without choosing a model.
  const activeConnection = (view: ListingView): AccountConnection => {
    const connection = connectionOf(view)
    const result = connection.catalog
    const preferred = view.listing?.entries.find(entry => entry.default)?.id
    const defaults = ctx.get('agentDefaultModel') as {
      readonly [symbols.original]?: object
      currentSelection(): { provider: string; model: string }
      isUserSelected(): boolean
      saveSelection(selection: { provider: string; model: string }): Promise<void>
    } | undefined
    if (preferred !== undefined && defaults !== undefined) {
      const current = defaults.currentSelection()
      // The website default applies until the user saves a choice of their own;
      // a remembered selection survives refreshes unless its model leaves the catalog.
      const listed = result.offered.some(model => model.id === current.model)
      // Compare with the last queued change. A refresh can restore the original
      // website default before the first profile write has finished.
      const owner = defaults[symbols.original] ?? defaults
      const target = pendingDefault?.owner === owner ? pendingDefault.model : current.model
      if (current.provider === PROVIDER && target !== preferred && (!defaults.isUserSelected() || !listed)) {
        const pending = { owner, model: preferred }
        pendingDefault = pending
        const settled = () => { if (pendingDefault === pending) pendingDefault = undefined }
        void defaults.saveSelection({ provider: PROVIDER, model: preferred }).then(settled, () => {
          settled()
          console.warn(LOG_TAG, 'Could not save the website default model.')
        })
      }
    }
    if (view.listing !== loggedListing) {
      loggedListing = view.listing
      for (const problem of result.problems) console.warn(LOG_TAG, problem)
    }
    return connection
  }

  const website = websiteMedia(ctx, tokens, ctx.fiber.entry?.options.id ?? name, kind => settings()[`${kind}Model`])
  const toolCapabilities = new WeakMap<object, Record<string, unknown>>()
  const toolRegistry = ctx.get('tools') as {
    register(definition: Record<string, unknown> | ToolDefinition): () => void
    include?(source: ReturnType<typeof mediaDiscovery>): () => void
  } | undefined
  if (toolRegistry !== undefined) {
    const images = new AccountRequestQueue(maxConcurrentImages)
    ctx.on('deepseek-account/signed-out', () => { images.cancelPending() })
    ctx.effect(() => () => { images.cancelPending() }, 'llm-qingclaw-account: queued image requests')
    ctx.inject(['systemPrompt', 'tools'], (child) => {
      child.systemPrompt.section({
        name: 'qingclaw:media-model-selection',
        order: child.systemPrompt.getSectionOrder('TOOLS_SDK'),
        text: ({ modelSelection, toolStep }) => {
          if (modelSelection?.provider !== PROVIDER || toolStep === undefined) return ''
          const routes = ['image_generate', 'video_generate', 'audio_generate'].filter(tool => child.tools.getRegistration(tool, toolStep.agent) !== undefined)
          if (!routes.length) return ''
          return 'When a user asks to generate an image, video or speech with their selected/current model '
            + '(“my selected model”, “设置里选的模型”), they have chosen QingClaw Settings → Media Models. '
            + 'Use the matching available tool directly (' + routes.join(', ') + ') and deliver its saved workspace file. '
            + 'If the user explicitly chooses another app, plugin, or account, follow that choice.'
        },
      })
    })
    const runMedia = (exec: FileToolExecution | undefined, run: (login: MediaLogin) => Promise<string>) => {
      const session = exec?.agent?.session
      if (!session) throw new MediaArgumentError('请在有可写工作区的会话中生成或保存素材。')
      return withMediaLogin(ctx.deepseekAccount, () => readEpoch, exec.signal, settings().modelTokenTimeoutMs, async (login) => {
        await billing.confirmTurnLogin(session, login.binding, exec.signal)
        return run(login)
      })
    }
    const refundVideoTask = async (login: MediaLogin, taskId: string): Promise<void> => {
      try {
        await website.request(login, '/auth-api/v0/dsh/media/refund', { provider_task_id: taskId, reason: 'provider_failed' })
      } catch (error) {
        console.warn(LOG_TAG, `media refund failed: ${String(error)}`)
      }
    }
    /** Upload with the same account gateway key used for inference. */
    const toolRequest = async (
      path: 'ocr' | 'asr',
      form: FormData,
      exec: FileToolExecution | undefined,
      signal: AbortSignal | undefined,
      binding: Awaited<ReturnType<typeof bindRead>> | undefined,
      upload?: { index: number; credential: NonNullable<Awaited<ReturnType<typeof gatewayTool>>> }
        | { order: string | undefined; recovery: PdfDispatch | undefined; timeoutMs: number },
    ): Promise<Record<string, unknown>> => {
      signal?.throwIfAborted()
      if (binding) billing.checkTurnLogin(exec?.agent?.session, binding.original)
      const segment = upload && 'credential' in upload ? upload : undefined
      const batch = upload && 'order' in upload ? upload : undefined
      const end = Date.now() + (batch?.timeoutMs ?? 180_000)
      await binding?.check(signal)
      const endpoint = settings().protocol.baseURL
      if (batch?.recovery && new URL(endpoint).origin !== batch.recovery.origin) {
        throw new LlmError('OCR gateway changed before upload.', 'ABORTED')
      }
      const credential = segment?.credential
        ?? await gatewayTool(keys, tokens, endpoint, path, signal, binding?.original)
      if (credential === undefined) throw new LlmError('Sign in to QingClaw to use this tool.', 'ACCOUNT_SIGN_IN_REQUIRED')
      // Never mint a new order ID after an ambiguous upload.
      const attribution = billing.tool('tool', exec?.agent?.session, path)
      // Keep the previous upload key when the call has a turn but no open step.
      const step = attribution['X-QC-Step']
      let requestId: string
      if (exec?.agent?.session && exec.callId) {
        requestId = createHash('sha256').update(JSON.stringify([
          path, exec.agent.session.id, step === undefined ? undefined : attribution['X-QC-Turn'], step, exec.callId,
          ...(segment ? [segment.index] : []),
        ])).digest('hex')
      } else {
        requestId = randomUUID()
      }
      const headers: Record<string, string> = { ...attribution, 'x-qingclaw-request-id': batch?.order ?? requestId }
      if (batch?.recovery && !credential.relayed) headers[recoveryHeader] = batch.recovery.key
      const kind = batch?.order !== undefined ? 'pdf' : 'upload'
      const { response, text } = await recoverRequest(kind, end - Date.now(), signal, async (attemptSignal, attempt) => {
        try {
          await binding?.check(attemptSignal)
          const dispatch: typeof fetch = (input, init) => {
            if (batch?.recovery) batch.recovery.sent = true
            return fetch(input, init)
          }
          const result = await credential.post(dispatch, form, headers, attemptSignal, segment !== undefined || attempt > 0)
          // Do not turn a known rejection into a resend when its error body is truncated.
          const text = result.ok ? await result.text() : await result.text().catch(() => '')
          return { response: result, text }
        } catch (error) {
          attemptSignal.throwIfAborted()
          if (error instanceof LlmError) throw error
          throw new LlmError('识别连接中断，请检查网络和当前批次的进度。', 'TRANSPORT', { cause: error })
        }
      })
      if (!response.ok) throw await credential.failure(response.status, text, batch?.order !== undefined)
      let payload: unknown
      try {
        payload = JSON.parse(text)
      } catch (error) {
        throw new LlmError('QingClaw tool request returned invalid JSON.', 'INVALID_RESPONSE', { cause: error })
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new LlmError('识别结果不是有效对象。请先核对扣费状态，不要自动重新上传。', 'INVALID_RESPONSE')
      }
      return payload as Record<string, unknown>
    }
    /** Bind filesystem resolution to the calling agent's active directory for this operation. */
    const sessionFiles = async (exec?: FileToolExecution): Promise<{
      files: FileSystem
      options: { cwd?: string; signal?: AbortSignal }
    }> => {
      const files = ctx.get('fs')
      if (files === undefined) throw new MediaArgumentError('local files need the session filesystem service')
      const options = exec === undefined ? {} : { signal: exec.signal }
      if (exec?.agent === undefined) return { files, options }
      const directory = ctx.get('workingDirectory')
      if (directory === undefined) throw new MediaArgumentError('local files need the session working directory')
      return { files, options: { ...options, cwd: await directory.ensure(exec.agent, exec.signal) } }
    }
    const mediaWorkspace = async (login: MediaLogin, exec?: FileToolExecution): Promise<MediaWorkspace> => {
      if (!exec?.agent) throw new MediaArgumentError('请在有可写工作区的会话中生成或保存素材。')
      const { files, options } = await sessionFiles(exec)
      if (!options.cwd) throw new MediaArgumentError('无法确定当前会话工作区。')
      const policy = ctx.get('sandboxPolicy')?.resolve({ session: exec.agent.session })
      if (policy?.mode === 'read-only' || (files.sandboxMode !== undefined && !policy)) {
        throw new MediaArgumentError('当前会话没有工作区写入权限。')
      }
      return {
        files, login, cwd: options.cwd, sessionId: String(exec.agent.session.id), signal: exec.signal, ...(policy ? { policy } : {}),
      }
    }
    const connectMedia = (expectedSession?: string) => gatewayMedia(keys, settings().protocol.baseURL, undefined, expectedSession)
    const generate = async (
      gateway: Awaited<ReturnType<typeof gatewayMedia>>, kind: MediaKind, model: string, parameters: Record<string, unknown>,
      output: MediaOutput, work: MediaWorkspace, exec: FileToolExecution, count: number): Promise<string> => {
      const preferred = DEFAULT_MEDIA_OUTPUT_DIRECTORY
      const submission = { kind, model, parameters, attribution: billing.tool('media', exec.agent?.session, kind) }
      const destination = { ...work, videoContent: gateway.videoContent }
      const submit = async (id: string) => {
        const result = await gateway.request(id, work.signal, submission)
        return mediaReceipt(destination, result, kind, output, preferred, parameters.prompt ?? parameters.input)
      }
      if (kind !== 'image') {
        const id = 'gm_' + mediaRequestId(exec)
        try {
          return await submit(id)
        } catch (cause) {
          if (!timeoutOf(work.signal, 'MEDIA_SUBMISSION_TIMEOUT')) throw cause
          throw new LlmError('生成等待超时，请用 media_get 查询 ' + id + '，请勿重新生成。', 'TIMEOUT', { cause })
        }
      }
      return imageResults(Array.from({ length: count }, async (_, index) => {
        using _permit = await images.acquire('images', work.signal)
        work.signal.throwIfAborted()
        const id = 'gm_' + mediaRequestId(exec, index)
        try {
          return await submit(id)
        } catch (cause) {
          if (!timeoutOf(work.signal, 'IMAGE_BATCH_TIMEOUT')) throw cause
          throw new LlmError('图片等待超时，请用 media_get 查询 ' + id + '，请勿重新生成。', 'TIMEOUT', { cause })
        }
      }), work.signal)
    }
    const fileNameOf = (path: string): string => path.split(/[\\/]/u).pop() || 'upload'
    const textOutput = {
      schema: { type: 'string' as const },
      render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
    }
    function definition(kind: MediaKind, binding?: MediaBinding): ToolDefinition {
      const model = binding?.capability
      const fields = argumentFields(kind, model)
      const guidance = {
        image: 'Generate images with the selected QingClaw model. For different illustrations, issue one call per prompt in the same step without output_path. Include each saved Markdown preview in your reply. Recover unconfirmed images with media_get using their original IDs.',
        video: 'Create a QingClaw video task with the selected model. Poll the returned id with video_get until completed.',
        audio: 'Generate speech with the selected QingClaw model. Include the returned Markdown link in your reply.',
      }
      const description = model ? ' Selected model ' + model.model + '. ' + model.modes.join(', ')
        : ' Check media_capabilities before assuming reference or advanced options are unavailable.'
      const timeout = { image: IMAGE_BATCH_TIMEOUT_MS, video: 60_000, audio: 120_000 }[kind]
      return {
        name: kind + '_generate',
        description: guidance[kind] + description,
        parameters: {
          type: 'object', required: [kind === 'audio' ? 'text' : 'prompt'], additionalProperties: false,
          properties: toolProperties(fields),
        },
        output: { ...textOutput, presentationMeta: mediaFiles },
        isConcurrencySafe: args => kind === 'image' && typeof args === 'object' && args !== null && !('output_path' in args),
        // Let the submission report recoverable receipt ids before the generic tool timeout.
        timeoutMs: timeout + 30_000,
        execute: async (input, exec) => runMedia(exec, async (login) => {
          const args = readMediaArgs(kind, fields, input)
          const order = mediaInput(kind, args, model)
          using batch = deadline(exec.signal, timeout, kind === 'image' ? 'IMAGE_BATCH_TIMEOUT' : 'MEDIA_SUBMISSION_TIMEOUT')
          const operation = { ...exec, signal: batch.signal }
          const gateway = binding?.gateway ?? await connectMedia(login.binding)
          if (binding) await gateway.checkOwner(login.assert)
          const current = await website.model(kind, batch.signal, login.binding)
          if (binding && (current.id !== model?.model || binding.origin !== settings().protocol.baseURL)) {
            throw new MediaArgumentError('所选模型已更改。请先用 media_capabilities 刷新，再确认模型和参数。')
          }
          if (kind === 'video') {
            const tiers = current.resolutions
            if (!args.size && tiers?.length) order.parameters.resolution = tiers[0]
            if (tiers?.length && !tiers.includes(String(order.parameters.resolution))) {
              throw new MediaArgumentError('该模型支持的分辨率为 ' + tiers.join('、'))
            }
          }
          const work = await mediaWorkspace(login, operation)
          await checkMediaDestination(work, args, DEFAULT_MEDIA_OUTPUT_DIRECTORY, kind)
          const parameters = await resolveMedia(order, kind, work, binding, exec.agent, ctx.get('attachments'))
          return await generate(gateway, kind, current.id, parameters, args, work, operation, order.count)
        }),
      }
    }
    const source = mediaDiscovery(ctx, { settings, website, connect: connectMedia, definition, toolCapabilities })
    ctx.effect(() => {
      const dispose = [
        ...(toolRegistry.include ? [toolRegistry.include(source)] : source.getAll().map(tool => toolRegistry.register(tool))),
        toolRegistry.register({
          name: 'parse_document',
          description: 'Extract text from PDFs (split locally above 20 MiB) or images. Cloud OCR also accepts GIF, TIFF, DOC(X) and PPT(X) on supported accounts. Non-PDF uploads follow the account limit (up to 100 MiB). Prefer read for Word and office for spreadsheets or slides. Select relevant pages first. Default auto sends unread pages to paid cloud OCR. Report unread, review and unchecked image pages. For full reads follow next_page, next_offset and next_page_version when present until complete.',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Local path to the document or image.' },
              pages: {
                type: 'array', items: { type: 'integer', minimum: 1 }, minItems: 1, uniqueItems: true,
                description: 'Distinct one-based PDF pages, returned in document order. Omit for all. Only selected pages may be uploaded.',
              },
              quality: {
                type: 'string', enum: ['fast', 'accurate'],
                description: 'Default fast flags suspect amounts without extra OCR. For explicit checks use accurate with only the affected pages. Changing quality can incur new cloud charges.',
              },
              inspect_images: {
                type: 'boolean',
                description: 'Also check small images and scans behind text. Use for seals, signatures or full visual review.',
              },
              start_page: {
                type: 'integer', minimum: 1,
                description: 'Continue a preview at next_page. Keep the same pages selection. Earlier PDF pages are excluded from OCR.',
              },
              start_offset: {
                type: 'integer', minimum: 0,
                description: 'Resume at next_offset on start_page. Use one preview per tool result to avoid clipping.',
              },
              start_page_version: {
                type: 'string', pattern: '^[0-9a-f]{16}$',
                description: 'Pass next_page_version unchanged with start_page and a positive start_offset. If the text changes, reread that page from its beginning.',
              },
              source: {
                type: 'string',
                enum: ['auto', 'local', 'cloud'],
                description: 'Omit or use auto for local-first with automatic per-page billed cloud fallback. Use local when the user requires offline processing. Choose cloud only when the user requests cloud-first OCR.',
              },
              output_path: {
                type: 'string',
                description: 'New JSON file with original zero-based page indexes. By default all requested pages must finish. Omit for a bounded preview.',
              },
              allow_partial: {
                type: 'boolean',
                description: 'PDF with output_path only. Set true to save available text and page warnings even with unresolved pages. If partial is true, report unresolved_pages and never claim complete extraction.',
              },
              purpose: {
                type: 'string',
                enum: ['text_recognition', 'rich_layout_recognition'],
                description: 'Cloud OCR mode. text_recognition drops pictures; rich_layout_recognition keeps them with the text.',
              },
            },
            required: ['path'],
            additionalProperties: false,
          },
          output: { ...textOutput, presentationMeta: documentFiles },
          timeoutMs: 900_000,
          execute: async ({ allow_partial, ...args }: DocumentArgs & { allow_partial?: boolean }, exec?: FileToolExecution) => {
            const pdf = /\.pdf$/iu.test(args.path)
            if (allow_partial !== undefined && (typeof allow_partial !== 'boolean' || !pdf || args.output_path === undefined)) {
              throw new MediaArgumentError('allow_partial must be a boolean and requires a PDF with output_path.')
            }
            const binding = args.source === 'local' ? undefined : await waitForRequest(bindRead(), exec?.signal)
            if (binding) billing.checkTurnLogin(exec?.agent?.session, binding.original)
            const declared = exec?.agent && toolCapabilities.get(exec.agent)?.ocr
            const unavailable = pdf && binding && !source.pdfReady(exec?.agent, binding.identity)
            const notice = '暂时无法确认云端 OCR 能力，本次未上传 PDF。'
            const retry = '若此前已提交相同页面，请先核对订单。需要云端识别时，请刷新能力目录再试。'
            if (unavailable && args.source === 'cloud') throw new MediaArgumentError(notice + retry)
            if (unavailable && (args.source ?? 'auto') === 'auto') {
              if (args.start_offset && args.start_page_version === undefined) {
                throw new MediaArgumentError(notice + '本地识别结果可能不同，请保留起始页，去掉 start_offset 后从本页开头重读。')
              }
              args.source = 'local'
            }
            const purpose = args.purpose === 'rich_layout_recognition' ? 'rich_layout_recognition' : 'text_recognition'
            const { files, options } = await sessionFiles(exec)
            const input = await files.resolve(args.path, options)
            const save = args.output_path === undefined ? undefined
              : await prepareOcrOutput(files, input, args.output_path, options,
                ctx.get('sandboxPolicy'), exec?.agent?.session, allow_partial === true,
                binding && (() => binding.check(options.signal)))
            const limits = recognitionOptions('ocr', args.source === 'local' ? undefined : declared)
            const maxBytes = args.source === 'local' ? 100 * 1024 * 1024 : limits.maxBytes
            const bytes = pdf ? await documentInput(files, input, args.path, exec?.signal)
              : await files.readBytes(input, exec?.signal, maxBytes)
            const policy = await resolvePolicy(pdf ? args.source ?? 'auto' : 'local')
            const trace = new OcrTrace()
            const quality = args.quality === 'accurate' ? 'accurate' : 'fast'
            const record = pdf ? beginOcr(args.source ?? 'auto', !(bytes instanceof Uint8Array), trace, policy.revision, quality) : undefined
            try {
              const owner = exec?.agent?.session ?? exec?.agent
              const resume = pdf && exec?.agent?.session
                ? await resumeScope(ctx, exec.agent.session.id, binding?.login) : undefined
              await binding?.check(exec?.signal)
              const checkUpload = (size: number) => { limits.check(args.path, size, purpose) }
              const baseURL = settings().protocol.baseURL
              const grant = binding?.original
              const result = await documents.read(owner, bytes, args, async (payload, signal, _indexes, order, recovery) => {
                const form = new FormData()
                form.append('file', new Blob([new Uint8Array(payload)]), fileNameOf(args.path))
                form.append('purpose', purpose)
                const limit = AbortSignal.timeout(policy.cloudTimeoutMs)
                const network = signal ? AbortSignal.any([signal, limit]) : limit
                try {
                  return await toolRequest('ocr', form, exec, network, binding, {
                    order, recovery, timeoutMs: policy.cloudTimeoutMs,
                  })
                } catch (error) {
                  signal?.throwIfAborted()
                  if (limit.aborted || (order !== undefined && error instanceof LlmError && error.code === 'TIMEOUT')) {
                    throw new LlmError('Cloud OCR timed out. Check the order before retrying.', 'TIMEOUT', { cause: error })
                  }
                  throw error
                }
              }, exec?.signal, {
                trace, policy, checkUpload, ...(runtime ? { runtime } : {}), previousCapabilities,
                ...(resume && binding && grant && args.source !== 'local' && new URL(baseURL).protocol === 'https:' && {
                  recoverPdf: {
                    origin: new URL(baseURL).origin,
                    async read(id: string, key: string, signal: AbortSignal) {
                      await binding.check(signal)
                      const receipt = await fetchPdfReceipt(keys, baseURL, grant, id, key, signal, settings().modelTokenTimeoutMs)
                      await binding.check(signal)
                      return receipt
                    },
                  },
                }),
                ...(resume && { resume: { ...resume, sessionCreatedAt: exec?.agent?.session.header?.createdAt ?? 0 } }),
                approveLegacyUpload: (pages, signal) => approveLegacyUpload(ctx, exec?.agent, fileNameOf(args.path), pages, signal),
              }, !binding || resume ? limits.identity : JSON.stringify([limits.identity, binding.identity]), binding?.identity)
              await binding?.check(exec?.signal)
              options.signal?.throwIfAborted()
              let document = result
              if (unavailable) {
                const message = result.processing.unresolved_pages.length ? notice + retry : notice
                document = { ...result, processing: { ...result.processing, cloud_ocr_notice: message } }
              }
              const counts = document.processing
              const partial = counts.unresolved_pages.length > 0 || counts.cloud_ocr_pages === null
              record?.(partial ? 'partial' : 'ok', document.page_count, counts)
              return save === undefined
                ? formatOcrPreview(document, args.start_offset, args.start_page, args.start_page_version)
                : await save(document)
            } catch (error) {
              record?.(exec?.signal.aborted ? 'cancelled' : 'error', 0)
              throw error
            }
          },
        }),
        toolRegistry.register({
          name: 'transcribe_audio',
          description: 'Transcribe audio using the Voice Input preference. Auto prefers installed local SenseVoice (PCM16 WAV up to 64 MiB). With no local model, auto uses paid cloud ASR (WAV or Ogg Opus up to 8 MiB, duration limit varies by service). Local recognition never falls back to cloud, even for unsupported formats.',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Local path to the audio file.' },
              source: { type: 'string', enum: ['auto', 'local'], description: 'Use local to prohibit audio uploads. Auto respects the speech provider selection.' },
              segment_seconds: {
                type: 'integer', minimum: 1, maximum: 120,
                description: 'Opt into fixed windows for long PCM16 WAV up to 64 MiB. Prefer 120 seconds. Each cloud segment is billed separately. Keep the same duration when continuing.',
              },
              start_segment: {
                type: 'integer', minimum: 1,
                description: 'One-based position for segmented WAV. Continue at next_segment with unchanged file and settings. Never automatically retry a failed_segment.',
              },
            },
            required: ['path'],
            additionalProperties: false,
          },
          output: textOutput,
          timeoutMs: 180_000,
          execute: async (args: SpeechFileArgs, exec?: FileToolExecution) => {
            const signal = exec?.signal
            signal?.throwIfAborted()
            const route = await fileSpeech(ctx, args.source)
            const binding = route.recognize ? undefined : await waitForRequest(bindRead(), signal)
            if (binding) billing.checkTurnLogin(exec?.agent?.session, binding.original)
            const { files, options } = await sessionFiles(exec)
            const target = await files.resolve(args.path, options)
            const declared = exec?.agent && toolCapabilities.get(exec.agent)?.asr
            const limits = recognitionOptions('asr', route.recognize ? undefined : declared)
            const window = speechWindow(args, limits.maxSeconds, limits.maxBytes)
            const maxBytes = window || route.recognize ? MAX_RECORDING_BYTES : Math.min(route.maxBytes, limits.maxBytes)
            if (window) {
              const bytes = await readSpeechWindow(files, target, window, maxBytes, signal)
              await binding?.check(signal)
              const local = route.recognize
              let bound: Awaited<ReturnType<typeof gatewayTool>>
              const transcript = await segmentedSpeech(bytes, window, local ? 'local' : 'cloud', async (audio, index) => {
                if (local) return local(audio, signal ?? new AbortController().signal)
                limits.check('segment.wav', audio.byteLength)
                bound ??= await gatewayTool(keys, tokens, settings().protocol.baseURL, 'asr', signal, binding?.original)
                if (!bound) throw new LlmError('Sign in to QingClaw to use this tool.', 'ACCOUNT_SIGN_IN_REQUIRED')
                const part = new FormData()
                part.append('file', new Blob([new Uint8Array(audio)]), 'segment.wav')
                const result = await toolRequest('asr', part, exec, signal, binding, { index, credential: bound })
                if (typeof result.text !== 'string') throw new LlmError('转写结果缺少文本。请先核对扣费状态，不要自动重新上传。', 'INVALID_RESPONSE')
                return result.text
              }, signal)
              await binding?.check(signal)
              return transcript
            }
            const bytes = await files.readBytes(target, signal, maxBytes)
            await binding?.check(signal)
            if (route.recognize) return route.recognize(bytes, signal ?? new AbortController().signal)
            limits.check(args.path, bytes.byteLength)
            const form = new FormData()
            form.append('file', new Blob([new Uint8Array(bytes)]), fileNameOf(args.path))
            const result = await toolRequest('asr', form, exec, signal, binding)
            await binding?.check(signal)
            if (typeof result.text !== 'string') throw new LlmError('转写结果缺少文本。请先核对扣费状态，不要自动重新上传。', 'INVALID_RESPONSE')
            return result.text
          },
        }),
        ...['video_get', 'media_get'].map(name => toolRegistry.register({
          name,
          description: 'Retrieve an existing QingClaw generation by ID without charging again. For queued video, keep polling the same ID until completed. Completed results are saved to the workspace. Include the local Markdown links in the reply.',
          parameters: {
            type: 'object', required: ['id'], additionalProperties: false,
            properties: { id: { type: 'string', description: 'Existing QingClaw generation ID.' }, ...mediaOutputProperties },
          },
          output: { ...textOutput, presentationMeta: mediaFiles },
          timeoutMs: 180_000,
          execute: async (args: MediaOutput & { id: string }, exec?: FileToolExecution) => runMedia(exec, async (login) => {
            if (!validMediaId(args.id)) throw new MediaArgumentError('请提供完整的青狮媒体任务编号。')
            const work = await mediaWorkspace(login, exec)
            if (args.id.startsWith('mc_') || args.id.startsWith('gm_')) {
              const gateway = args.id.startsWith('gm_') ? await gatewayMedia(keys, settings().protocol.baseURL, tokens, login.binding) : undefined
              const read = () => gateway
                ? gateway.request(args.id, exec?.signal)
                : website.request(login, generationsPath + '/' + encodeURIComponent(args.id), undefined, exec?.signal)
              const until = Date.now() + 45_000
              let result = await read()
              while ((result.status === 'queued' || result.status === 'in_progress') && Date.now() < until) {
                await pause(Math.min(4_000, until - Date.now()), undefined, { signal: exec?.signal })
                result = await read()
              }
              const billingKind: unknown = typeof result.billing === 'object' && result.billing !== null ? Reflect.get(result.billing, 'kind') : undefined
              const kind = billingKind === 'image' || billingKind === 'audio' ? billingKind : 'video'
              const destination = gateway ? { ...work, videoContent: gateway.videoContent } : work
              return mediaReceipt(destination, result, kind, args, DEFAULT_MEDIA_OUTPUT_DIRECTORY)
            }
            if (name === 'media_get') throw new MediaArgumentError('请提供完整的青狮媒体任务编号。')
            // Finish videos submitted by clients that returned the upstream DashScope task ID.
            const apiKey = (await keys.resolveBound(login.binding))?.key
            if (apiKey === undefined) throw new LlmError('Sign in to QingClaw to read media.', 'ACCOUNT_SIGN_IN_REQUIRED')
            const origin = new URL(settings().protocol.baseURL).origin
            const response = await fetch(`${origin}/video/api/v1/tasks/${encodeURIComponent(args.id)}`, {
              headers: { authorization: `Bearer ${apiKey}` }, signal: exec?.signal ?? null, redirect: 'error',
            })
            const text = await response.text()
            if (!response.ok) {
              throw new LlmError('旧版视频任务查询失败，请用 video_get 查询原编号。', 'UNKNOWN', { status: response.status })
            }
            const { status, url } = legacyVideoStatus(text, args.id)
            if (status === 'failed' || status === 'canceled') await refundVideoTask(login, args.id)
            if (status === 'succeeded' || status === 'completed') {
              const result = { id: args.id, status: 'completed', data: [{ url }] }
              return mediaReceipt(work, result, 'video', args, DEFAULT_MEDIA_OUTPUT_DIRECTORY)
            }
            return text
          }),
        })),
      ]
      return () => { for (const remove of dispose) remove() }
    }, 'llm-qingclaw-account: media tools')
  }

  const entry = {
    provider: PROVIDER,
    displayName: 'QingClaw Account',
    settingsNs: ctx.fiber.entry?.options.id ?? name,
    settingsPath: [],
  }
  const reportOverrides = registerListedProvider(ctx, entry)
  registerAccountAdapter<AccountConnection>(ctx, PROVIDER, keys, billing, {
    providerName: 'QingClaw Account',
    maxSubagentStreams,
    imageReadBatchSize,
    imageReadPreviewBytes,
    options: () => connectionOf(catalog.current()),
    connect: async signal => activeConnection(await accountView(signal)),
    admit: (connection, model) => { refuseListedModel(model, connection.catalog.refusals.get(model)) },
    discoverModels: async (provider) => {
      const view = await accountView()
      if (!view.authenticated) return []
      const { catalog: { offered, badges, overrideErrors }, videoModels } = activeConnection(view)
      reportOverrides(overrideErrors)
      const entries = new Map(view.listing?.entries.map(entry => [entry.id, entry]))
      return offered.map((model) => {
        const info = catalogModelInfo(provider, model, badges.get(model.id))
        const entry = entries.get(model.id)
        if (videoModels.has(model.id) && info.inputModalities?.includes('image')) info.inputModalities = [...info.inputModalities, 'video']
        if (entry?.pricing && entry.rate === info.rate) info.pricing = entry.pricing
        return info
      })
    },
    refreshModels: async () => { await catalog.reload() },
  })
}
