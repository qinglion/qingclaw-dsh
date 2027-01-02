/** OpenAI-compatible chat for the signed-in QingClaw account. */
import { waitForRequest } from './network-recovery.ts'
import type {} from '@deepseek-ai/dsh-settings'
import type { Context } from '@deepseek-ai/cordis'
import { deepEqual } from '@deepseek-ai/cosmokit'
import { getOrCreateAnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import {
  ACCOUNT_QUOTA_EXCEEDED_CODE, LlmAdapter, LlmError, QUOTA_EXCEEDED_CODE,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import { providerError } from '@deepseek-ai/dsh-llm-deepseek'
import type { ResolvedDeepSeekOptions } from '@deepseek-ai/dsh-llm-deepseek'
import { createPiAiAdapterForProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import type { PiAiAdapter, PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { projectDocumentPreviews, reviewedImageLimits } from '@qinglion/dsh-qingclaw-document-previews'
import { z } from 'zod'
import { type BillingContext, validBillingSession } from './billing-context.ts'
import { prepareChatVideo } from './chat-video.ts'
import { ChatUploadTransport } from './chat-upload.ts'
import { DEFAULT_BASE_URL } from './config.ts'
import { AccountImageTransport } from './png-transport.ts'
import type { ModelKeyCache } from './model-key.ts'
import { projectRepeatedReads } from './repeated-reads.ts'
import { STREAM_INTERRUPTED, UPLOAD_INTERRUPTED } from './retry-budget.ts'
import { AccountRequestTiming } from './request-timing.ts'
import { installSearchRecall, projectSearchHistory } from './search-history.ts'
import { guideRecovery, installHistoryRecovery } from './history-recovery.ts'
import { AccountRequestQueue } from './account-request-queue.ts'

const gatewayError = z.object({ error: z.object({ code: z.string() }), state: z.string().optional() })

function isSubagent(ctx: Context, request: Pick<GenerateOptions<string>, 'sessionId'>): boolean {
  return request.sessionId !== undefined && ctx.get('sessions')?.get(request.sessionId)?.header.origin === 'subagent'
}

interface AccountTransport {
  ctx: Context
  keys: ModelKeyCache
  billing: BillingContext
  recovery: ReturnType<typeof installHistoryRecovery>
  subagents: AccountRequestQueue
  uploads: ChatUploadTransport
  vision: boolean
  imageReadBatchSize: number
  imageReadPreviewBytes: number
  images?: WeakMap<object, AccountImageTransport>
}

interface AccountDirectory<C extends ResolvedDeepSeekOptions> {
  providerName: string
  maxSubagentStreams: number
  imageReadBatchSize: number
  imageReadPreviewBytes: number
  options(): C
  connect(signal?: AbortSignal): Promise<C>
  admit(connection: C, model: string): void
  discoverModels(provider: string): Promise<LlmModelInfo[]>
  refreshModels(provider: string): Promise<void>
}

/**
 * Register the account chat route while keeping discovery independent of the quota-gated credential.
 * @param ctx - plugin lifetime with the host LLM registry.
 * @param provider - stable account route used by saved sessions.
 * @param keys - request-bound credentials and gateway denial reconciliation.
 * @param billing - Active account operations shared with paid tools.
 * @param directory - website-backed model catalog, admission rules, and current settings.
 */
export function registerAccountAdapter<C extends ResolvedDeepSeekOptions & { videoModels: ReadonlySet<string> }>(
  ctx: Context, provider: string, keys: ModelKeyCache, billing: BillingContext, directory: AccountDirectory<C>,
): void {
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  const recovery = installHistoryRecovery(ctx, provider)
  installSearchRecall(ctx, provider, session => recovery(session)?.through ?? undefined)
  const subagents = new AccountRequestQueue(directory.maxSubagentStreams)
  ctx.on('deepseek-account/signed-out', () => { subagents.cancelPending() })
  ctx.effect(() => () => { subagents.cancelPending() }, 'llm-qingclaw-account: queued subagent requests')
  const uploads = new ChatUploadTransport()
  const images = new WeakMap<object, AccountImageTransport>()
  const transport = (connection: C, model: string): AccountTransport => {
    const vision = connection.models.find(item => item.id === model)?.inputModalities?.includes('image') === true
    const route = {
      ctx, keys, billing, subagents, vision, recovery, uploads,
      imageReadBatchSize: directory.imageReadBatchSize, imageReadPreviewBytes: directory.imageReadPreviewBytes,
    }
    if (model === 'deepseek-flash' && connection.baseURL === DEFAULT_BASE_URL) return { ...route, images }
    return route
  }
  let last: { profile: PiAiProviderProfile; adapter: PiAiAdapter } | undefined
  let userId: ReturnType<typeof getOrCreateAnonymousUserId> | undefined
  const forModel = (connection: C, model: string): PiAiAdapter => {
    const entry = connection.models.find(item => item.id === model)
    const profile: PiAiProviderProfile = {
      api: 'openai-completions',
      baseURL: connection.baseURL,
      displayName: directory.providerName,
      streamIdleTimeoutMs: connection.streamIdleTimeoutMs,
      maxRequestImageBytes: connection.maxInlineRequestImageBytes,
      maxRequestImages: connection.maxImagesPerRequest,
      imageOffloadCountQuantum: connection.imageOffloadCountQuantum,
      ...(entry?.imagePixelBudget === undefined ? {} : {
        requestImagePixelBudget: entry.imagePixelBudget === 'low' ? 512 * 512 : entry.imagePixelBudget,
      }),
      ...(entry?.imageTargetBytes === undefined ? {} : { requestImageMaxBytes: entry.imageTargetBytes }),
      reasoning: connection.defaults.thinking === 'disabled' ? 'off' : connection.defaults.reasoningEffort ?? 'high',
      models: [{
        id: model,
        name: entry?.name ?? model,
        contextWindow: entry?.contextWindow ?? connection.defaultContextWindow,
        maxTokens: entry?.maxTokens ?? connection.maxTokens,
        input: entry?.inputModalities ?? ['text'],
        reasoningEfforts: connection.defaults.thinking === 'disabled' ? { off: null } : {
          off: null, low: 'low', high: 'high', max: 'max',
        },
      }],
      compat: {
        supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: false,
        supportsUsageInStreaming: true, maxTokensField: 'max_tokens',
        thinkingFormat: 'qwen', supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true,
      },
    }
    // Each prepared call keeps its own immutable catalog/endpoint even if settings or identity change.
    if (last && deepEqual(profile, last.profile)) return last.adapter
    const adapter = createPiAiAdapterForProfile(ctx, provider, profile, {
      resolveApiKey: () => keys.resolve(),
      prepareHeaders: (request, headers) => {
        headers.set('x-deepseek-harness-user-id', userId ??= getOrCreateAnonymousUserId())
        if (validBillingSession(request.sessionId)) headers.set('x-deepseek-harness-session-id', String(request.sessionId))
        if (isSubagent(ctx, request)) headers.set('X-QC-Task-Class', 'background')
        if (request.purpose === 'compaction') headers.set('x-deepseek-harness-compact', '1')
        return headers
      },
    })
    last = { profile, adapter }
    return adapter
  }

  const resolve = async (connection: C, adapter: PiAiAdapter, route: string, model: string, signal?: AbortSignal) => {
    const info = await adapter.resolveModel(route, model, signal)
    const inputs = connection.models.find(item => item.id === model)?.inputModalities
    return connection.videoModels.has(model) && inputs?.includes('image')
      ? { ...info, inputModalities: [...inputs, 'video' as const] } : info
  }
  const account = new class extends LlmAdapter {
    override providerInfo() { return { id: provider, name: directory.providerName } }
    override providerRetryPolicy() {
      const policy = directory.options().retryPolicy
      if (policy.mode !== 'normal' || !policy.retryableCodes.includes('TIMEOUT')
        || !policy.retryableCodes.includes('TRANSPORT')) return policy
      const codes = new Set([...policy.retryableCodes, UPLOAD_INTERRUPTED, 'ACCOUNT_TOKEN_INVALID', 'ACCOUNT_QUOTA_HELD'])
      return Object.freeze({ ...policy, retryableCodes: Object.freeze([...codes]) })
    }
    override listModels(route: string) { return directory.discoverModels(route) }
    override refreshModels(route: string) { return directory.refreshModels(route) }
    override async resolveModel(route: string, model: string, signal?: AbortSignal) {
      const connection = await directory.connect(signal)
      return resolve(connection, forModel(connection, model), route, model, signal)
    }
    override imageRequestPricing(route: string, model: string) {
      const connection = directory.options()
      if (!connection.models.some(item => item.id === model)) return undefined
      return forModel(connection, model).imageRequestPricing(route, model)
    }
    override imageRequestTarget(route: string, model: string, ref: Parameters<PiAiAdapter['imageRequestTarget']>[2]) {
      return forModel(directory.options(), model).imageRequestTarget(route, model, ref)
    }
    override async prepareCall(route: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
      const connection = await directory.connect(signal)
      directory.admit(connection, model)
      const adapter = forModel(connection, model)
      const info = await resolve(connection, adapter, route, model, signal)
      const target = transport(connection, model)
      return { model: info, stream: options => accountStream(adapter, target, options, info.defaultMaxTokens) }
    }
    override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      const connection = directory.options()
      directory.admit(connection, options.model)
      const cap = connection.models.find(item => item.id === options.model)?.maxTokens ?? connection.maxTokens
      return accountStream(forModel(connection, options.model), transport(connection, options.model), options, cap)
    }
  }()
  const registration = ctx.llm.registerAdapter([provider], account)
  let registeredPolicy = account.providerRetryPolicy()
  ctx.on('loader/volatile-update', () => {
    let next: typeof registeredPolicy
    try { next = account.providerRetryPolicy() } catch (error) { ctx.logger.warn(error); return }
    if (deepEqual(next, registeredPolicy)) return
    registration.replace([provider])
    registeredPolicy = next
  })
}

// Auxiliary purpose keys are contributed by other plugins in the host build.
function accountHistory(route: AccountTransport, request: GenerateOptions<string>) {
  const main = request.purpose === undefined
  const tools = main ? request.tools : undefined
  const session = main && request.sessionId !== undefined ? route.ctx.get('sessions')?.get(request.sessionId) : undefined
  const recovery = session && route.recovery(session)
  const through = recovery?.through ?? undefined
  const previews = projectDocumentPreviews(
    route.ctx, projectSearchHistory(request.messages, tools, through), route.vision ? tools : undefined, route.imageReadBatchSize,
  )
  const messages = projectRepeatedReads(request.messages, previews, tools)
  return { messages: guideRecovery(messages, recovery), through, main }
}

/** Retain gateway status, Retry-After and request ids that the SDK otherwise flattens into a string. */
async function * accountStream(
  adapter: PiAiAdapter, route: AccountTransport, options: GenerateOptions, defaultMaxTokens: number | undefined,
): AsyncGenerator<StreamChunk> {
  const timing = new AccountRequestTiming()
  const chunks = accountChunks(adapter, route, options, defaultMaxTokens, timing)
  const observe = (chunk: StreamChunk) => {
    if (chunk.type === 'finish' && chunk.reason.kind !== 'aborted' && !options.signal?.aborted && timing.interruption) {
      // Keep emitted text and tool fragments as an attempt. A model stop alone cannot authorize tool execution.
      const failure = { code: STREAM_INTERRUPTED, message: '回复传输中断，已停止重试。请在用量明细中核对。' }
      return timing.observe({ type: 'finish', reason: { kind: 'error', failure } })
    }
    const message = chunk.type === 'finish' && (chunk.reason.kind === 'stop' || chunk.reason.kind === 'tool-calls')
      && !options.signal?.aborted && timing.toolBatchError
    if (message) {
      // Preserve live chunks and usage as an attempt, without committing any calls from the invalid batch.
      // The SDK may stop on a CR before we see the LF. Never invent a receipt or retry that unconfirmed order.
      const code = timing.confirmedDone ? 'PI_AI_ERROR' : STREAM_INTERRUPTED
      const failure = { code, message }
      return timing.observe({ type: 'finish', reason: { kind: 'error', failure } })
    }
    return timing.observe(chunk)
  }
  try {
    while (true) {
      let item
      try {
        item = await chunks.next()
      } catch (error) {
        // Preserve typed quota, HTTP and idle timeout facts even when the adapter throws.
        if (!(error instanceof LlmError)) throw error
        const failure = error.failure
        const kind = options.signal?.aborted || failure.code === 'ABORTED' ? 'aborted' : 'error'
        yield observe({ type: 'finish', reason: { kind, failure } })
        return
      }
      if (item.done) return
      yield observe(item.value)
    }
  } finally {
    timing.close()
    await chunks.return(undefined)
  }
}

async function * accountChunks(
  adapter: PiAiAdapter, route: AccountTransport, options: GenerateOptions, defaultMaxTokens: number | undefined,
  timing: AccountRequestTiming,
): AsyncGenerator<StreamChunk> {
  options.signal?.throwIfAborted()
  const { keys, images } = route
  const binding = await waitForRequest(keys.resolveBound(), options.signal)
  if (!binding) throw new LlmError('Sign in to QingClaw to use the account provider.', 'ACCOUNT_SIGN_IN_REQUIRED')
  const payment = await route.billing.chat(options, binding.sessionKey)
  timing.mark('credentialReadyMs')
  using slot = isSubagent(route.ctx, options) ? await route.subagents.acquire(binding.sessionKey, options.signal) : undefined
  if (slot?.waited) {
    timing.mark('subagentAdmittedMs')
    if (await waitForRequest(keys.resolveBound(), options.signal) !== binding) {
      throw new LlmError('QingClaw account changed while the subagent request was queued.', 'ABORTED')
    }
  }
  options.signal?.throwIfAborted()
  const { stop, ...request } = options
  const { messages, through, main } = accountHistory(route, request)
  const video = await prepareChatVideo(route.ctx, messages, options.signal)
  const imageLimits = route.vision && main && route.imageReadBatchSize > 0
    ? reviewedImageLimits(route.ctx, messages, request.tools, payment.order.retryingUpload, route.imageReadPreviewBytes, through)
    : undefined
  timing.mark('historyReadyMs')
  let failure: LlmError | undefined
  const chunks = adapter.stream({
    ...request, messages: video.messages,
    ...(request.maxTokens === undefined && defaultMaxTokens !== undefined ? { maxTokens: defaultMaxTokens } : {}),
  }, {
    apiKey: binding.key,
    onProviderStreamEvent: (event) => { timing.observeChoice(event) },
    onPayload: async (body: unknown) => {
      let cache = images?.get(binding)
      if (images && !cache) {
        cache = new AccountImageTransport()
        images.set(binding, cache)
      }
      const projection = await cache?.project(body, request.signal)
      const payload = video.payload(projection?.body ?? body)
      timing.payload(payload, projection)
      return stop === undefined ? payload : { ...(payload as object), stop }
    },
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
      for (const [name, value] of Object.entries(payment.headers)) headers.set(name, value)
      let response: Response
      try {
        response = await route.uploads.send({
          input, init: { ...init, headers, redirect: 'error' }, order: payment.order, keys, binding, timing,
        })
      } catch (error) {
        if (error instanceof LlmError) failure = error
        throw error
      }
      if (!response.ok) {
        const text = await response.clone().text()
        let body: unknown
        try { body = JSON.parse(text) } catch (_invalidErrorBody) { /* A gateway may return an unstructured HTTP error. */ }
        const error = providerError(body ?? { error: { message: `QingClaw model request failed (${response.status})` } },
          response.status, response.headers)
        // An upstream quota message is not evidence about the user's wallet.
        failure = error
        if (error.code === QUOTA_EXCEEDED_CODE) {
          failure = LlmError.fromFailure({ ...error.failure, code: response.status === 429 ? 'RATE_LIMIT' : 'INVALID_RESPONSE',
            message: '模型服务暂不可用，请稍后重试。' }, { cause: error })
        }
        const receipt = gatewayError.safeParse(body).data
        const code = receipt?.error.code
        const held = (response.status === 402 || response.status === 429) && code === 'ACCOUNT_QUOTA_HELD'
        // The gateway echoes the submitted key before trying to reserve credit.
        const echoed = response.headers.get('X-QC-Request-ID')
        const uncertainAdmission = receipt?.state !== undefined || (echoed !== null && echoed !== payment.key)
        // Only these chat read errors precede order admission. A generic 400/408
        // or a response carrying a receipt cannot establish that fact.
        if ((response.status === 408 && code === 'request_body_timeout')
          || (response.status === 400 && code === 'invalid_request_body')) {
          const uncertain = receipt?.state !== undefined || response.headers.has('X-QC-Request-ID')
          failure = LlmError.fromFailure({
            ...error.failure, code: uncertain ? 'ACCOUNT_ORDER_CHECK' : UPLOAD_INTERRUPTED,
            message: uncertain ? '请在用量明细中核对上次请求。' : '本次请求上传中断。',
          }, { cause: error })
        } else if (response.status === 409 && code === 'duplicate_request' && receipt?.state === 'released') {
          payment.order.release(payment.key)
          failure = new LlmError('上次请求已释放，未扣费。', 'SERVER', { ...error.failure, cause: error })
        } else if (response.status === 409 || code === 'billing_pending'
          || (uncertainAdmission && (response.status === 401 || (held && error.failure.providerRetryAfterMs !== undefined)))) {
          const message = code === 'duplicate_request' && receipt?.state === 'settled'
            ? '上次请求已经结算，已停止重试。请在用量明细中核对。'
            : '暂时无法确认上次请求的扣费状态，已停止重试。请在用量明细中核对。'
          failure = LlmError.fromFailure({ ...error.failure, code: 'ACCOUNT_ORDER_CHECK', message }, { cause: error })
        } else if (code === 'provider_rejected' || code === 'provider_unreachable') {
          payment.order.release(payment.key)
        } else if (held) {
          failure = LlmError.fromFailure({
            ...error.failure, code, message: '额度暂被进行中的任务占用，请稍后重试。',
          }, { cause: error })
        } else if (response.status === 402 && (code === 'ACCOUNT_QUOTA' || code === 'insufficient_balance')) {
          await keys.reconcileQuota(binding)
          failure = new LlmError(error.message, ACCOUNT_QUOTA_EXCEEDED_CODE, { ...error.failure, cause: error })
        } else if (response.status === 401) {
          keys.reject(binding)
          failure = new LlmError(error.message, 'ACCOUNT_TOKEN_INVALID', { ...error.failure, cause: error })
        }
      }
      return response
    },
  }, imageLimits)
  for await (const chunk of chunks) {
    if (chunk.type === 'finish' && chunk.reason.kind !== 'error' && chunk.reason.kind !== 'aborted'
      && !await waitForRequest(keys.isCurrent(binding, 'login', options.signal), options.signal)) {
      throw new LlmError('青狮账号已切换，已停止接收旧任务的回复。', 'ABORTED')
    }
    if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
      if (failure) throw failure
      // A provider failure after admission cannot establish the wallet balance or settlement.
      if (chunk.reason.failure.code === QUOTA_EXCEEDED_CODE) {
        throw LlmError.fromFailure({ ...chunk.reason.failure, code: 'ACCOUNT_ORDER_CHECK',
          message: '暂时无法确认上次请求的扣费状态，请在用量明细中核对。' })
      }
    }
    yield chunk
  }
}
