/** QingClaw short-token authentication, model discovery, and model gating. */
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import type { Context } from '@deepseek-ai/cordis'
import { APP_IDENTITY, attributionHeaders, LlmError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-working-directory'
import {
  catalogModelInfo, createModelListingCache, listedRate, refuseListedModel,
  resolveAdapterOptions, resolveListedCatalog,
} from '@deepseek-ai/dsh-llm-deepseek'
import type {
  ListedCatalog, ListingEntry, ListingView, ModelListing, ResolvedDeepSeekOptions,
} from '@deepseek-ai/dsh-llm-deepseek'
import { listedPricing } from './listed-pricing.ts'
import { BillingContext } from './billing-context.ts'
import { registerAccountAdapter } from './gateway-adapter.ts'
import { Config, plainOptions, resolveOptions } from './config.ts'
import {
  dataUrlOf, DEFAULT_VIDEO_SECONDS, imageMediaTypeOf, isHostedReference, MAX_IMAGE_BYTES, mediaKindOf,
  MediaArgumentError, readVideoArgs, SMART_DURATION,
} from './media.ts'
import type { MediaItem, MediaKind, MediaType, VideoArgs } from './media.ts'
import { fileSpeech } from './file-speech.ts'
import { gatewayTool } from './gateway-tools.ts'
import { AccountRequestQueue } from './account-request-queue.ts'
import { imageResults } from './image-batch.ts'
import { gatewayMedia } from './gateway-media.ts'
import { generationsPath, websiteMedia } from './website-media.ts'
import { checkMediaDestination, mediaOutputProperties, mediaReceipt, type MediaOutput, type MediaWorkspace } from './media-save.ts'
import { DEFAULT_MEDIA_OUTPUT_DIRECTORY } from './media-output-path.ts'
import { ModelKeyCache } from './model-key.ts'
import { ModelTokenCache } from './model-token.ts'
import { recoverRequest, waitForRequest } from './network-recovery.ts'
import { installOcrPolicy } from './ocr-policy.ts'
import { resumeScope } from './ocr-resume.ts'
import { OcrTrace } from './ocr-run.ts'
import { installOcrSettings } from './ocr-settings.ts'
import { installOcrDiagnostics } from './ocr-diagnostics.ts'
import { documentInput } from './pdf-batches.ts'
import { DocumentReader, type DocumentArgs } from './document-reader.ts'
import { formatOcrPreview, prepareOcrOutput } from './ocr-output.ts'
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
  const data = typeof body === 'object' && body !== null && Array.isArray(Reflect.get(body, 'data'))
    ? Reflect.get(body, 'data') as unknown[]
    : []
  const entries: ListingEntry[] = []
  let skipped = 0
  for (const item of data) {
    if (typeof item !== 'object' || item === null) { skipped += 1; continue }
    const id: unknown = Reflect.get(item, 'id')
    if (typeof id !== 'string' || id.length === 0) { skipped += 1; continue }
    const rawName: unknown = Reflect.get(item, 'name')
    const name = typeof rawName === 'string' ? rawName.trim() : ''
    const isDefault = Reflect.get(item, 'default') === true
    const rawModalities: unknown = Reflect.get(item, 'input_modalities')
    const inputModalities = Array.isArray(rawModalities)
      ? rawModalities.filter((value): value is 'text' | 'image' => value === 'text' || value === 'image')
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
  return { entries, skipped }
}

export function apply(ctx: Context, config: Config): void {
  const environment = launchEnvironmentOf(ctx)
  const settings = () => resolveOptions(plainOptions(config), environment)
  const { maxSubagentStreams, maxConcurrentImages } = settings()
  installTurnUsageRefresh(ctx, PROVIDER)
  installRetryBudget(ctx, PROVIDER)
  const billing = new BillingContext(ctx)
  installUsageReport(ctx, PROVIDER, billing)
  const tokens = new ModelTokenCache({
    account: ctx.deepseekAccount,
    rejectUrl: () => settings().protocol.baseURL,
    timeoutMs: () => settings().modelTokenTimeoutMs,
  })
  const keys = new ModelKeyCache({ account: ctx.deepseekAccount, timeoutMs: () => settings().modelTokenTimeoutMs })
  const documents = new DocumentReader()
  const enabled = installOcrSettings(ctx, ctx.fiber.entry?.options.id ?? name, () => config.ocrDiagnostics.get())
  const beginOcr = installOcrDiagnostics(ctx, enabled)
  const resolvePolicy = installOcrPolicy(ctx, config.ocrCloudTimeoutMs)
  const runtime = environment.getFrom('DSH_PRIMARY_RUNTIME', ['process'])?.value
  ctx.effect(() => () => Promise.all([tokens.dispose(), keys.dispose(), documents.dispose()]), 'llm-qingclaw-account: credential caches')
  ctx.on('deepseek-account/signed-out', () => { tokens.clear(); keys.clear(); documents.clear() })

  const webRegistry = ctx.get('web') as {
    registerSearchProvider(provider: WebSearchProvider): () => void
    registerFetchProvider(provider: WebFetchProvider): () => void
  } | undefined
  if (webRegistry !== undefined) {
    const webTools = new QingclawWebTools({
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
  const catalog = createModelListingCache(ctx, name, PROVIDER, {
    settings: () => settings().catalog,
    credential: async () => {
      const token = await tokens.resolve()
      return token === undefined ? undefined : { [MODEL_TOKEN_HEADER]: `Bearer ${token}` }
    },
    load: async (url, credential, signal) => {
      try {
        const listing = await requestQingclawListing(url, credential, signal)
        const identity = tokens.listingIdentity(credential[MODEL_TOKEN_HEADER])
        if (identity !== undefined) owners.set(listing, { url, identity })
        return listing
      } catch (error) {
        if (error instanceof LlmError && error.failure.status === 401) {
          const rejected = credential[MODEL_TOKEN_HEADER]
          if (rejected !== undefined && rejected.startsWith('Bearer ')) tokens.reject(rejected.slice('Bearer '.length))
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
  const connectionOf = (view: ListingView): AccountConnection => {
    const resolved = settings()
    const result = resolveListedCatalog({
      listing: view.listing?.entries,
      supported: supportedFor(view),
      overrides: resolved.modelOverrides,
      routeMaxTokens: resolved.protocol.maxTokens,
      clientVersion: APP_IDENTITY.version,
    })
    return { ...resolved.protocol, models: result.resolution, catalog: result }
  }

  // Synchronous token and image estimates read the catalog without choosing a model.
  const activeConnection = (view: ListingView): AccountConnection => {
    const connection = connectionOf(view)
    const result = connection.catalog
    const preferred = view.listing?.entries.find(entry => entry.default)?.id
    const defaults = ctx.get('agentDefaultModel') as {
      currentSelection(): { provider: string; model: string }
      isUserSelected(): boolean
      saveSelection(selection: { provider: string; model: string }): Promise<void>
    } | undefined
    if (preferred !== undefined && defaults !== undefined) {
      const current = defaults.currentSelection()
      // The website default applies until the user saves a choice of their own;
      // a remembered selection survives refreshes unless its model leaves the catalog.
      const listed = result.offered.some(model => model.id === current.model)
      if (current.provider === PROVIDER && current.model !== preferred && (!defaults.isUserSelected() || !listed)) {
        void defaults.saveSelection({ provider: PROVIDER, model: preferred })
      }
    }
    if (view.listing !== loggedListing) {
      loggedListing = view.listing
      for (const problem of result.problems) console.warn(LOG_TAG, problem)
    }
    return connection
  }

  const website = websiteMedia(ctx, tokens, ctx.fiber.entry?.options.id ?? name, kind => settings()[`${kind}Model`])
  const toolRegistry = ctx.get('tools') as {
    register(definition: Record<string, unknown>): () => void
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
          const routes = ['image_generate', 'video_generate', 'audio_generate'].filter(tool => child.tools.registered(tool, toolStep.agent) !== undefined)
          if (!routes.length) return ''
          return 'When a user asks to generate an image, video or speech with their selected/current model '
            + '(“my selected model”, “设置里选的模型”), they have chosen QingClaw Settings → Media Models. '
            + 'Use the matching available tool directly (' + routes.join(', ') + ') and deliver its saved workspace file. '
            + 'If the user explicitly chooses another app, plugin, or account, follow that choice.'
        },
      })
    })
    const refundVideoTask = async (taskId: string): Promise<void> => {
      try {
        await website.request('/auth-api/v0/dsh/media/refund', { provider_task_id: taskId, reason: 'provider_failed' })
      } catch (error) {
        console.warn(LOG_TAG, `media refund failed: ${String(error)}`)
      }
    }
    const videoStatusOf = (text: string): string | undefined => {
      try {
        const parsed = JSON.parse(text) as { status?: string; output?: { task_status?: string } }
        return (parsed.status ?? parsed.output?.task_status)?.toLowerCase()
      } catch {
        return undefined
      }
    }
    /** Upload with the same account gateway key used for inference. */
    const toolRequest = async (
      path: 'ocr' | 'asr',
      form: FormData,
      exec?: FileToolExecution,
      signal?: AbortSignal,
      batchOrder?: string,
      ocrTimeout = config.ocrCloudTimeoutMs,
      isCurrent?: () => Promise<boolean>,
    ): Promise<Record<string, unknown>> => {
      signal?.throwIfAborted()
      const end = Date.now() + (path === 'ocr' ? ocrTimeout : 180_000)
      if (isCurrent && !await waitForRequest(isCurrent(), signal)) {
        throw new LlmError('QingClaw account changed before PDF upload.', 'ABORTED')
      }
      const credential = await gatewayTool(keys, tokens, settings().protocol.baseURL, path, signal)
      if (credential === undefined) throw new LlmError('Sign in to QingClaw to use this tool.', 'ACCOUNT_SIGN_IN_REQUIRED')
      // Never mint a new order ID after an ambiguous upload.
      const attribution = billing.tool('tool', exec?.agent?.session, path)
      // Keep the previous upload key when the call has a turn but no open step.
      const step = attribution['X-QC-Step']
      const requestId = exec?.agent?.session && exec.callId
        ? createHash('sha256').update(JSON.stringify([
          path, exec.agent.session.id, step === undefined ? undefined : attribution['X-QC-Turn'], step, exec.callId,
        ])).digest('hex')
        : randomUUID()
      const headers = { ...attribution, 'x-qingclaw-request-id': batchOrder ?? requestId }
      const { response, text } = await recoverRequest('upload', end - Date.now(), signal, async (attemptSignal, attempt) => {
        try {
          if (isCurrent && !await waitForRequest(isCurrent(), attemptSignal)) {
            throw new LlmError('QingClaw account changed before PDF upload.', 'ABORTED')
          }
          const result = await credential.post(fetch, form, headers, attemptSignal, attempt > 0)
          // Do not turn a known rejection into a resend when its error body is truncated.
          const text = result.ok ? await result.text() : await result.text().catch(() => '')
          return { response: result, text }
        } catch (error) {
          attemptSignal.throwIfAborted()
          if (error instanceof LlmError) throw error
          throw new LlmError('识别连接中断，请检查网络和当前批次的进度。', 'TRANSPORT', { cause: error })
        }
      })
      if (!response.ok) throw await credential.failure(response.status, text)
      try {
        return JSON.parse(text) as Record<string, unknown>
      } catch (error) {
        throw new LlmError('QingClaw tool request returned invalid JSON.', 'INVALID_RESPONSE', { cause: error })
      }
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
    const mediaWorkspace = async (exec?: FileToolExecution): Promise<MediaWorkspace> => {
      if (!exec?.agent) throw new MediaArgumentError('请在有可写工作区的会话中生成或保存素材。')
      const { files, options } = await sessionFiles(exec)
      if (!options.cwd) throw new MediaArgumentError('无法确定当前会话工作区。')
      const policy = ctx.get('sandboxPolicy')?.resolve({ session: exec.agent.session })
      if (policy?.mode === 'read-only' || (files.sandboxMode !== undefined && !policy)) {
        throw new MediaArgumentError('当前会话没有工作区写入权限。')
      }
      return { files, cwd: options.cwd, sessionId: String(exec.agent.session.id), signal: exec.signal, ...(policy ? { policy } : {}) }
    }
    const connectMedia = () => gatewayMedia(keys, settings().protocol.baseURL)
    const generate = async (
      gateway: Awaited<ReturnType<typeof gatewayMedia>>, kind: MediaKind, model: string, parameters: Record<string, unknown>,
      output: MediaOutput, exec?: FileToolExecution, count = 1): Promise<string> => {
      const work = await mediaWorkspace(exec)
      const preferred = DEFAULT_MEDIA_OUTPUT_DIRECTORY
      await checkMediaDestination(work, output, preferred, kind)
      const submission = { kind, model, parameters, attribution: billing.tool('media', exec?.agent?.session, kind) }
      const destination = { ...work, videoContent: gateway.videoContent }
      const submit = async (id: string) => {
        const result = await gateway.request(id, work.signal, submission)
        return mediaReceipt(destination, result, kind, output, preferred, parameters.prompt ?? parameters.input)
      }
      if (kind !== 'image') return submit('gm_' + mediaRequestId(exec))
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
    /**
     * Turn one media argument into a reference the gateway fetches or decodes.
     * @param value - hosted URL, data URL, or local path.
     * @param type - media slot the value fills.
     * @param exec - active session and cancellation signal.
     * @returns the value to send in the request body.
     */
    const mediaReference = async (value: string, type: MediaType, exec?: FileToolExecution): Promise<string> => {
      if (isHostedReference(value)) {
        if (/^http:/iu.test(value)) throw new MediaArgumentError('参考素材请使用 HTTPS 或 oss:// 地址。')
        if (/^data:/iu.test(value) && (mediaKindOf(type) !== 'image' || !/^data:image\/(?:png|jpeg|webp|bmp);base64,/u.test(value))) {
          throw new MediaArgumentError('仅图片参考素材支持 data URL，请使用 JPEG、PNG、WebP 或 BMP 图片。')
        }
        return value
      }
      if (mediaKindOf(type) !== 'image') {
        throw new MediaArgumentError(type + ' must be an https or oss:// URL; only images are read from local files')
      }
      const mediaType = imageMediaTypeOf(value)
      if (mediaType === undefined) {
        throw new MediaArgumentError('image must be an https URL, an oss:// URL, a data URL, or a local .jpg/.png/.webp/.bmp file')
      }
      const { files, options } = await sessionFiles(exec)
      const target = await files.resolve(value, options)
      return dataUrlOf(await files.readBytes(target, exec?.signal, MAX_IMAGE_BYTES), mediaType)
    }
    /**
     * Resolve every media slot of one call into the array the gateway routes on.
     * @param call - validated arguments.
     * @param exec - active session and cancellation signal.
     * @returns media slots in prompt-reference order.
     */
    const collectMedia = async (call: VideoArgs, exec?: FileToolExecution): Promise<MediaItem[]> => {
      const slots: { type: MediaType; value: string }[] = [
        ...(call.firstFrame === undefined ? [] : [{ type: 'first_frame' as const, value: call.firstFrame }]),
        ...(call.lastFrame === undefined ? [] : [{ type: 'last_frame' as const, value: call.lastFrame }]),
        ...call.referenceImages.map(value => ({ type: 'reference_image' as const, value })),
        ...call.referenceVideos.map(value => ({ type: 'reference_video' as const, value })),
        ...call.referenceAudios.map(value => ({ type: 'reference_audio' as const, value })),
      ]
      const media: MediaItem[] = []
      for (const slot of slots) media.push({ type: slot.type, url: await mediaReference(slot.value, slot.type, exec) })
      return media
    }
    const generateVideo = async (args: MediaOutput, exec?: FileToolExecution): Promise<string> => {
      const call = readVideoArgs(args)
      const media = await collectMedia(call, exec)
      const gateway = await connectMedia()
      const model = await website.model('video', exec?.signal)
      const seconds = call.seconds === SMART_DURATION ? DEFAULT_VIDEO_SECONDS : call.seconds
      const explicitSize = 'size' in args && args.size
      const resolution = explicitSize ? call.resolution : model.resolutions?.[0] ?? call.resolution
      if (model.resolutions?.length && !model.resolutions.includes(resolution)) {
        throw new MediaArgumentError('该模型支持的分辨率为 ' + model.resolutions.join('、'))
      }
      return generate(gateway, 'video', model.id, { prompt: call.prompt, seconds, resolution, ratio: call.ratio, sound: call.sound, media }, args, exec)
    }
    const textOutput = {
      schema: { type: 'string' as const },
      render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
    }
    ctx.effect(() => {
      const dispose = [
        toolRegistry.register({
          name: 'image_generate',
          description: 'Generate images with the selected QingClaw model. For different illustrations, issue one call per prompt in the same step without output_path. Use n for variations of one prompt. Include each saved Markdown preview in your reply. Recover unconfirmed images with media_get using their original IDs.',
          parameters: {
            type: 'object', required: ['prompt'], additionalProperties: false,
            properties: {
              ...mediaOutputProperties,
              prompt: { type: 'string', description: 'Complete visual description.' },
              size: { type: 'string', description: 'Image dimensions supported by the selected model; omit to use its default.' },
              n: { type: 'integer', description: 'Number of images, 1-4.' },
            },
          },
          output: textOutput,
          // Explicit filenames can collide. Automatic filenames include the per-call receipt ID.
          isConcurrencySafe: (args: unknown) => typeof args === 'object' && args !== null && !('output_path' in args),
          // Allow time to return outstanding receipt IDs before the generic timeout replaces the result.
          timeoutMs: IMAGE_BATCH_TIMEOUT_MS + 30_000,
          execute: async (args: MediaOutput & { prompt: string; size?: string; n?: number }, exec?: FileToolExecution) => {
            const count = args.n ?? 1
            if (!Number.isInteger(count) || count < 1 || count > 4) throw new MediaArgumentError('n must be 1 to 4')
            if (count > 1 && args.output_path !== undefined) throw new MediaArgumentError('生成多张图片时请使用 output_dir。')
            using batch = deadline(exec?.signal, IMAGE_BATCH_TIMEOUT_MS, 'IMAGE_BATCH_TIMEOUT')
            const gateway = await connectMedia()
            const model = await website.model('image', batch.signal)
            const input = { prompt: args.prompt, size: args.size, n: 1 }
            return await generate(gateway, 'image', model.id, input, args, { ...exec, signal: batch.signal }, count)
          },
        }),
        toolRegistry.register({
          name: 'video_generate',
          description: 'Create a QingClaw video task with the selected video model. Poll the returned id with video_get until completed. '
            + 'Pass firstFrame to animate a picture, or images/videos/audios to compose from references.',
          parameters: {
            type: 'object',
            properties: {
              ...mediaOutputProperties,
              prompt: {
                type: 'string',
                description: 'What the clip shows: subject, action, camera movement, and style. '
                  + 'Address reference media as "image 1", "video 1", or "audio 1" in send order.',
              },
              seconds: {
                type: 'string',
                description: 'Whole seconds from 2 to 30, or "auto" to use the default of 5.',
              },
              size: {
                type: 'string',
                description: 'Output size such as 1280x720; omit to use the model’s first configured resolution.',
              },
              ratio: {
                type: 'string',
                description: 'Frame ratio: adaptive, 21:9, 16:9, 4:3, 1:1, 3:4, or 9:16. Omit to follow the media.',
              },
              sound: {
                type: 'boolean',
                description: 'Omit unless an audio track setting was requested and the selected model supports it.',
              },
              firstFrame: {
                type: 'string',
                description: 'Picture the clip starts from: an https, oss://, or data: URL, or a local image path.',
              },
              lastFrame: {
                type: 'string',
                description: 'Picture the clip ends on, in the same forms as firstFrame.',
              },
              images: {
                type: 'array',
                items: { type: 'string' },
                description: 'Up to 10 reference images: URLs or local image paths.',
              },
              videos: {
                type: 'array',
                items: { type: 'string' },
                description: 'Up to 5 reference videos: hosted mp4/mov URLs, 15 seconds in total.',
              },
              audios: {
                type: 'array',
                items: { type: 'string' },
                description: 'Up to 5 reference audio tracks: hosted mp3/wav URLs, 15 seconds in total.',
              },
            },
            required: ['prompt'],
            additionalProperties: false,
          },
          output: textOutput,
          timeoutMs: 60_000,
          execute: generateVideo,
        }),
        toolRegistry.register({
          name: 'audio_generate',
          description: 'Generate speech using the selected QingClaw speech model. Include the returned local Markdown link to the saved audio in your response.',
          parameters: {
            type: 'object', required: ['text'], additionalProperties: false,
            properties: {
              ...mediaOutputProperties,
              text: { type: 'string', description: 'Text to synthesize.' },
              voice: { type: 'string', description: 'Optional voice supported by the selected model.' },
            },
          },
          output: textOutput,
          timeoutMs: 120_000,
          execute: async (args: MediaOutput & { text: string; voice?: string }, exec?: FileToolExecution) => {
            const gateway = await connectMedia()
            const model = await website.model('audio', exec?.signal)
            return generate(gateway, 'audio', model.id, { input: args.text, voice: args.voice }, args, exec)
          },
        }),
        toolRegistry.register({
          name: 'parse_document',
          description: 'Extract text from PDF (split locally above 20 MiB) or image (up to 20 MiB). Use read for Word. Load office for spreadsheets or slides. Select relevant pages first. Default auto sends unread pages to paid cloud OCR. Report unread, review and unchecked image pages. For full reads follow next_page and next_offset until complete.',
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
                description: 'Default fast flags suspect amounts without extra OCR. Use accurate for requested amount checks or a detected discrepancy. In auto this can bill cloud pages.',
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
              source: {
                type: 'string',
                enum: ['auto', 'local', 'cloud'],
                description: 'Omit or use auto for local-first with automatic per-page billed cloud fallback. Use local when the user requires offline processing. Choose cloud only when the user requests cloud-first OCR.',
              },
              output_path: {
                type: 'string',
                description: 'New JSON file for complete results of the requested pages with original zero-based indexes. Omit for a bounded preview.',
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
          output: textOutput,
          timeoutMs: 900_000,
          execute: async (args: DocumentArgs, exec?: FileToolExecution) => {
            const purpose = args.purpose === 'rich_layout_recognition' ? 'rich_layout_recognition' : 'text_recognition'
            const { files, options } = await sessionFiles(exec)
            const input = await files.resolve(args.path, options)
            const save = args.output_path === undefined ? undefined
              : await prepareOcrOutput(files, input, args.output_path, options, ctx.get('sandboxPolicy'), exec?.agent?.session)
            const bytes = await documentInput(files, input, args.path, exec?.signal)
            const pdf = /\.pdf$/iu.test(args.path)
            const policy = await resolvePolicy(pdf ? args.source ?? 'auto' : 'local')
            const trace = new OcrTrace()
            const record = pdf ? beginOcr(args.source ?? 'auto', !(bytes instanceof Uint8Array), trace, policy.revision,
              args.quality === 'accurate' ? 'accurate' : 'fast') : undefined
            try {
              const owner = exec?.agent?.session ?? exec?.agent
              const resume = pdf && exec?.agent?.session ? await resumeScope(ctx, exec.agent.session.id) : undefined
              const document = await documents.read(owner, bytes, args, async (payload, signal, _indexes, order) => {
                const form = new FormData()
                form.append('file', new Blob([new Uint8Array(payload)]), fileNameOf(args.path))
                form.append('purpose', purpose)
                const limit = AbortSignal.timeout(policy.cloudTimeoutMs)
                const network = signal ? AbortSignal.any([signal, limit]) : limit
                try {
                  return await toolRequest('ocr', form, exec, network, order, policy.cloudTimeoutMs, resume?.isCurrent)
                } catch (error) {
                  signal?.throwIfAborted()
                  if (limit.aborted) throw new LlmError('Cloud OCR timed out. Check the order before retrying.', 'TIMEOUT')
                  throw error
                }
              }, exec?.signal, { trace, policy, ...(runtime ? { runtime } : {}), ...(resume ? { resume } : {}) })
              options.signal?.throwIfAborted()
              const counts = document.processing
              const partial = counts.unresolved_pages.length > 0 || counts.cloud_ocr_pages === null
              record?.(partial ? 'partial' : 'ok', document.page_count, counts)
              return save === undefined ? formatOcrPreview(document, args.start_offset, args.start_page) : await save(document)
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
            },
            required: ['path'],
            additionalProperties: false,
          },
          output: textOutput,
          timeoutMs: 180_000,
          execute: async (args: { path: string; source?: 'auto' | 'local' }, exec?: FileToolExecution) => {
            const signal = exec?.signal
            signal?.throwIfAborted()
            const route = await fileSpeech(ctx, args.source)
            const { files, options } = await sessionFiles(exec)
            const target = await files.resolve(args.path, options)
            const bytes = await files.readBytes(target, signal, route.maxBytes)
            if (route.recognize) return route.recognize(bytes, signal ?? new AbortController().signal)
            const form = new FormData()
            form.append('file', new Blob([new Uint8Array(bytes)]), fileNameOf(args.path))
            const result = await toolRequest('asr', form, exec, signal)
            return typeof result.text === 'string' ? result.text : ''
          },
        }),
        ...['video_get', 'media_get'].map(name => toolRegistry.register({
          name,
          description: 'Retrieve an existing QingClaw generation by ID without charging again. For queued video, keep polling the same ID until completed. Completed results are saved to the workspace. Include the local Markdown links in the reply.',
          parameters: {
            type: 'object', required: ['id'], additionalProperties: false,
            properties: { id: { type: 'string', description: 'Existing QingClaw generation ID.' }, ...mediaOutputProperties },
          },
          output: textOutput,
          timeoutMs: 180_000,
          execute: async (args: MediaOutput & { id: string }, exec?: FileToolExecution) => {
            const work = await mediaWorkspace(exec)
            if (args.id.startsWith('mc_') || args.id.startsWith('gm_')) {
              const gateway = args.id.startsWith('gm_') ? await gatewayMedia(keys, settings().protocol.baseURL, tokens) : undefined
              const read = () => gateway
                ? gateway.request(args.id, exec?.signal)
                : website.request(generationsPath + '/' + encodeURIComponent(args.id), undefined, exec?.signal)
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
            const apiKey = await keys.resolve()
            if (apiKey === undefined) throw new LlmError('Sign in to QingClaw to read media.', 'ACCOUNT_SIGN_IN_REQUIRED')
            const origin = new URL(settings().protocol.baseURL).origin
            const response = await fetch(`${origin}/video/api/v1/tasks/${encodeURIComponent(args.id)}`, {
              headers: { authorization: `Bearer ${apiKey}` }, signal: exec?.signal ?? null, redirect: 'error',
            })
            const text = await response.text()
            if (!response.ok) throw new LlmError(`QingClaw video status failed: ${response.status} ${text.slice(0, 300)}`, 'UNKNOWN')
            const status = videoStatusOf(text)
            if (status === 'failed' || status === 'canceled') await refundVideoTask(args.id)
            if (status === 'succeeded' || status === 'completed') {
              const { output } = JSON.parse(text) as { output: { video_url?: string } }
              return mediaReceipt(work, { id: args.id, status: 'completed', data: [{ url: output.video_url }] }, 'video', args, DEFAULT_MEDIA_OUTPUT_DIRECTORY)
            }
            return text
          },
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
  const directory = ctx.llm.registerConfigurableProviders([entry])
  let reportedError: string | undefined
  const discovered = (view: ListingView): AccountConnection => {
    const connection = activeConnection(view)
    const error = connection.catalog.overrideErrors.length === 0 ? undefined : connection.catalog.overrideErrors.join('; ')
    if (error !== reportedError) {
      reportedError = error
      directory.replace([error === undefined ? entry : { ...entry, error }])
    }
    return connection
  }

  registerAccountAdapter<AccountConnection>(ctx, PROVIDER, keys, billing, {
    providerName: 'QingClaw Account',
    maxSubagentStreams,
    options: () => connectionOf(catalog.current()),
    connect: async signal => activeConnection(await accountView(signal)),
    admit: (connection, model) => { refuseListedModel(model, connection.catalog.refusals.get(model)) },
    discoverModels: async (provider) => {
      const view = await accountView()
      if (!view.authenticated) return []
      const { offered, badges } = discovered(view).catalog
      const entries = new Map(view.listing?.entries.map(entry => [entry.id, entry]))
      return offered.map((model) => {
        const info = catalogModelInfo(provider, model, badges.get(model.id))
        const entry = entries.get(model.id)
        if (entry?.pricing && entry.rate === info.rate) info.pricing = entry.pricing
        return info
      })
    },
    refreshModels: async () => { await catalog.reload() },
  })
}
