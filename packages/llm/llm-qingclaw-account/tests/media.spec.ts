/** Video tool arguments, media slots, and the request body the gateway receives. */
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LocalFileSystem } from '../../../fs/fs-local/src/index.ts'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { AccountRequestCredential, DeepSeekAccount, PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { renderPrompt, SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as QingClawAccount from '../src/index.ts'
import { normalizedMediaOutputDirectory } from '../src/media-output-path.ts'
import {
  dataUrlOf, imageMediaTypeOf, isHostedReference, mediaKindOf, MediaArgumentError,
  readVideoArgs, resolutionOf, SMART_DURATION, VIDEO_RATIOS, videoSynthesisRequest,
} from '../src/media.ts'

const contexts: Context[] = []
const workspaces: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of workspaces.splice(0)) await rm(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

/** One tool as the plugin registered it. */
interface RegisteredTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  execute(args: unknown, exec?: { callId?: string; signal?: AbortSignal; agent?: { session: { id: string } } }): Promise<unknown>
}

/** Fields exposed to the model after a successful local save. */
interface SavedFile {
  path: string
  workspace_path: string
  markdown: string
  audio_base64?: string
}

function savedReceipt(value: unknown) {
  return JSON.parse(String(value)) as { id: string; data: SavedFile[] }
}

async function mount(options: { root?: string; readOnly?: boolean; imageModel?: string; maxConcurrentImages?: number } = {}) {
  const root = options.root ?? await mkdtemp(join(tmpdir(), 'qingclaw-media-test-'))
  if (!options.root) workspaces.push(root)
  const registered: RegisteredTool[] = []
  const definitions = new Map<string, ToolDefinition>()
  let session: PlatformSession = {
    origin: 'https://platform.test',
    token: 'long-lived-device-session',
    userId: null,
    requestHeaders: { 'x-test-device': 'website-only' },
  }
  const refreshUsage = vi.fn(async (): Promise<void> => {})
  const account: Pick<DeepSeekAccount, 'getPlatformSession' | 'refreshUsage'> & {
    resolveRequestCredential: (url: string) => Promise<AccountRequestCredential>
  } = {
    getPlatformSession: async (): Promise<PlatformSession> => session,
    refreshUsage,
    resolveRequestCredential: async () => ({
      headers: {}, revoked: new AbortController().signal, reject: async (): Promise<void> => {},
    }),
  }
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  const readLogin = vi.spyOn(account, 'getPlatformSession')
  ctx.provide('deepseekAccount', account as DeepSeekAccount)
  const allowedByAgent = new WeakMap<object, Set<string>>()
  // A sibling plugin owns tools in Desktop. Providing it at the root would grant every plugin access.
  await ctx.plugin((provider) => {
    provider.provide('tools', {
      getRegistration: (name: string, scope: object) => allowedByAgent.get(scope)?.has(name) ? definitions.get(name) : undefined,
      register: (definition: RegisteredTool & ToolDefinition) => {
        definitions.set(definition.name, definition)
        const execute = definition.execute.bind(definition)
        registered.push({ ...definition, execute: (args, exec) => execute(args, {
          signal: new AbortController().signal, agent: { session: { id: 'same-session' } }, ...exec,
        }) })
        return () => {}
      },
    })
  })
  await ctx.plugin(LocalFileSystem, { cwd: root })
  ctx.provide('workingDirectory', { ensure: async () => root })
  if (options.readOnly) ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'read-only', workspaceRoot: root }) })
  await ctx.plugin(QingClawAccount, {
    baseURL: 'https://gateway.test/v1',
    ...(options.imageModel === undefined ? {} : { imageModel: options.imageModel }),
    ...(options.maxConcurrentImages === undefined ? {} : { maxConcurrentImages: options.maxConcurrentImages }),
  })
  const video = registered.find(tool => tool.name === 'video_generate')
  if (video === undefined) throw new Error('video_generate was not registered')
  const switchAccount = () => { session = { ...session, token: 'other-device-session' } }
  return { ctx, video, registered, definitions, allowedByAgent, root, switchAccount, refreshUsage, readLogin }
}

const payload = (result: Record<string, unknown>) => Response.json({ code: 0, data: { biz_code: 0, biz_data: result } })
const gatewayURL = 'https://gateway.test/v1/media/generations'

function gatewayId(request: Request): string {
  if (request.method === 'POST') return 'gm_' + request.headers.get('idempotency-key')!
  return request.url.slice(gatewayURL.length + 1)
}

function imageId(callId: string, index: number): string {
  return 'gm_' + createHash('sha256').update(JSON.stringify(['same-session', callId, index])).digest('hex')
}

function gatewayReceipt(request: Request, kind: 'video' | 'image' | 'audio', status: 'queued' | 'in_progress' | 'completed' | 'failed',
  fields: Record<string, unknown> = {}) {
  const billing = { kind, status: 'authorized', amount: 60, net_amount: 0 }
  if (status === 'completed') Object.assign(billing, { status: 'charged', net_amount: 60 })
  if (status === 'failed') billing.status = 'refunded'
  return Response.json({ id: gatewayId(request), model: kind + '-first', status, billing, ...fields })
}

function mediaRoutes(
  generate: (request: Request) => Promise<Response> | Response,
  asset?: (request: Request) => Response | Promise<Response>,
  catalog?: () => Response,
) {
  const exp = Math.floor(Date.now() / 3_600_000) * 3600 + 7200
  const token = 'header.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.sig'
  const calls: Request[] = []
  let key: string | undefined = 'gateway-key'
  let held: number | undefined
  const exhaustBalance = (reserved?: number) => { key = undefined; held = reserved }
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    calls.push(request)
    const url = new URL(request.url)
    if (url.origin !== 'https://gateway.test' || key !== undefined) {
      expect(request.headers.has('x-qingclaw-receipt-token')).toBe(false)
    }
    if (url.origin !== 'https://platform.test') {
      for (const header of ['x-dsh-auth-token', 'x-test-device', 'x-api-key', 'cookie']) {
        expect(request.headers.has(header)).toBe(false)
      }
      expect(request.credentials).toBe('omit')
    }
    if (url.origin === 'https://cdn.test') {
      expect(request.headers.has('authorization')).toBe(false)
      if (asset) return asset(request)
      return new Response(url.pathname.endsWith('.mp4') ? 'movie' : 'picture',
        { headers: { 'content-type': url.pathname.endsWith('.mp4') ? 'video/mp4' : 'image/png' } })
    }
    if (url.origin === 'https://gateway.test') {
      if (key === undefined) {
        expect(request.method).toBe('GET')
        expect(request.headers.has('authorization')).toBe(false)
        expect(request.headers.get('x-qingclaw-receipt-token')).toBe(token)
      } else {
        expect(request.headers.get('authorization')).toBe('Bearer ' + key)
      }
      if (url.pathname.endsWith('/content')) {
        expect(request.method).toBe('GET')
        expect(request.redirect).toBe('manual')
        return generate(request)
      }
      expect(request.redirect).toBe('error')
      if (request.method === 'POST') {
        expect(request.url).toBe(gatewayURL)
        expect(request.headers.get('x-qc-purpose')).toBe('media')
        expect(request.headers.get('x-qc-session-id')).toBe('same-session')
        expect(request.headers.get('idempotency-key')).toMatch(/^[a-f0-9]{64}$/u)
        expect(request.headers.get('content-type')).toBe('application/json')
        expect(await request.clone().json()).not.toHaveProperty('request_id')
      } else {
        expect(request.method).toBe('GET')
        expect(request.url).toMatch(/^https:\/\/gateway\.test\/v1\/media\/generations\/gm_[a-f0-9]{64}$/u)
        expect(request.headers.has('idempotency-key')).toBe(false)
        expect(request.headers.has('x-qc-session-id')).toBe(false)
        expect(request.headers.has('x-qc-purpose')).toBe(false)
      }
      return generate(request)
    }
    expect(url.origin).toBe('https://platform.test')
    expect(request.headers.has('authorization')).toBe(false)
    if (url.pathname === '/auth-api/v0/dsh/models') {
      expect(request.headers.get('x-dsh-auth-token')).toBe('Bearer ' + token)
      if (catalog) return catalog()
      const kind = url.searchParams.get('kind')
      if (!kind) throw new Error('A media model query must specify its kind')
      return Response.json({ data: [
        { id: kind + '-first', kind, default: true, resolutions: ['720P', '1080P'] },
        { id: kind + '-second', kind },
      ] })
    }
    const grant = request.headers.get('x-dsh-auth-token')
    expect(['long-lived-device-session', 'other-device-session']).toContain(grant)
    if (url.pathname === '/auth-api/v0/dsh/model_token') return payload({ token, token_type: 'Bearer', expires_in: 900, expires_at: exp })
    if (url.pathname === '/auth-api/v0/dsh/model_key') {
      expect(request.method).toBe('POST')
      expect(await request.json()).toEqual({})
      if (key === undefined) {
        return Response.json({ code: 40300, data: { reason: 'no_quota', remaining_tokens: 0, quota_held: held } }, { status: 403 })
      }
      key = grant === 'other-device-session' ? 'other-key' : 'gateway-key'
      return payload({ api_key: key })
    }
    expect(request.method).toBe('GET')
    expect(url.pathname).toMatch(/^\/auth-api\/v0\/dsh\/media\/generations\/mc_/u)
    return generate(request)
  })
  return { calls, fetcher, exhaustBalance }
}

it('keeps Unicode directory components and rejects embedded controls', () => {
  expect(normalizedMediaOutputDirectory('相册/👩‍⚖️/e\u0301')).toBe('相册/👩‍⚖️/e\u0301')
  for (const code of [0, 9, 10, 31]) {
    expect(() => normalizedMediaOutputDirectory('相册/图' + String.fromCharCode(code) + '片')).toThrow()
  }
})

it('advertises the media arguments to both native and PTC chat models', async () => {
  const { registered } = await mount()
  for (const [name, field] of [
    ['image_generate', 'prompt'], ['video_generate', 'prompt'], ['audio_generate', 'text'], ['video_get', 'id'],
  ] as const) {
    expect(registered.find(tool => tool.name === name)?.parameters).toMatchObject({
      type: 'object', required: [field], properties: { [field]: { type: 'string' } },
    })
  }
})

it('guides explicit media-model selections only on the QingClaw account and for admitted tools', async () => {
  const { ctx, definitions, allowedByAgent } = await mount()
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  const prompt = async (provider: string, tools: string[]) => {
    const agent = {} as Parameters<typeof ToolStep.capture>[1]
    allowedByAgent.set(agent, new Set(tools))
    const visible = [...definitions.values()].filter(tool => tools.includes(tool.name))
    return renderPrompt(await ctx.systemPrompt.assemble({
      modelSelection: { provider, model: 'chat' },
      toolStep: ToolStep.capture({ getAll: () => visible }, agent),
    }))
  }

  const selection = 'QingClaw Settings → Media Models'
  const all = ['image_generate', 'video_generate', 'audio_generate']
  const active = await prompt('deepseek-account', all)
  expect(active).toContain(selection)
  expect(active).toContain(all.join(', '))
  expect(active).toContain('explicitly chooses another app, plugin, or account, follow that choice')
  const restricted = await prompt('deepseek-account', ['image_generate'])
  expect(restricted).toContain('image_generate')
  expect(restricted).not.toContain('video_generate')
  expect(await prompt('deepseek-account', [])).not.toContain(selection)
  expect(await prompt('third-party', all)).not.toContain(selection)
  expect(renderPrompt(await ctx.systemPrompt.assemble())).not.toContain(selection)
})

describe('video generation arguments', () => {
  it('defaults the clip to five seconds at 480P with no media', () => {
    expect(readVideoArgs({ prompt: 'a whale' })).toEqual({
      prompt: 'a whale', seconds: 5, resolution: '480P',
      referenceImages: [], referenceVideos: [], referenceAudios: [],
    })
  })

  it('reads the duration from a number, a numeric string, or auto', () => {
    expect(readVideoArgs({ prompt: 'a whale', seconds: 9 }).seconds).toBe(9)
    expect(readVideoArgs({ prompt: 'a whale', seconds: '12' }).seconds).toBe(12)
    expect(readVideoArgs({ prompt: 'a whale', seconds: 'auto' }).seconds).toBe(SMART_DURATION)
  })

  it.each(['0', '1', '31', '2.5', 'soon'])('rejects the duration %s', (seconds) => {
    expect(() => readVideoArgs({ prompt: 'a whale', seconds })).toThrow(MediaArgumentError)
  })

  it('requires a prompt', () => {
    expect(() => readVideoArgs({})).toThrow('prompt is required')
    expect(() => readVideoArgs({ prompt: '   ' })).toThrow('prompt is required')
  })

  it.each([
    ['1280x720', '720P'],
    ['1920x1080', '1080P'],
    ['720p', '720P'],
    ['640x480', '480P'],
    ['4k', '4K'],
    ['2048x1440', '1440P'],
  ])('maps %s onto the %s tier', (size, expected) => {
    expect(resolutionOf(size)).toBe(expected)
  })

  it('rejects a size that names no tier', () => {
    expect(() => resolutionOf('wide')).toThrow('size must be a resolution tier')
  })

  it.each(VIDEO_RATIOS)('accepts the ratio %s', (ratio) => {
    expect(readVideoArgs({ prompt: 'a whale', ratio }).ratio).toBe(ratio)
  })

  it('reads auto as the adaptive ratio and rejects an unknown one', () => {
    expect(readVideoArgs({ prompt: 'a whale', ratio: 'auto' }).ratio).toBe('adaptive')
    expect(() => readVideoArgs({ prompt: 'a whale', ratio: '2:1' })).toThrow('ratio must be one of')
  })

  it('refuses to mix frame animation with reference composition', () => {
    expect(() => readVideoArgs({
      prompt: 'a whale', firstFrame: 'https://cdn.test/a.png', images: ['https://cdn.test/b.png'],
    })).toThrow('one call is either a frame animation or a reference composition')
  })

  it('caps the reference slots', () => {
    const images = Array.from({ length: 11 }, (_value, index) => `https://cdn.test/${index}.png`)
    expect(() => readVideoArgs({ prompt: 'a whale', images })).toThrow('at most 10')
    expect(() => readVideoArgs({ prompt: 'a whale', images: images.slice(0, 10) })).not.toThrow()
  })

  it('keeps first and last frame separate from the reference lists', () => {
    const call = readVideoArgs({
      prompt: 'a whale', firstFrame: 'https://cdn.test/first.png', lastFrame: 'https://cdn.test/last.png',
    })
    expect(call.firstFrame).toBe('https://cdn.test/first.png')
    expect(call.lastFrame).toBe('https://cdn.test/last.png')
    expect(call.referenceImages).toEqual([])
  })
})

describe('video request body', () => {
  it('sends the prompt, duration, and resolution of a text-only clip', () => {
    const call = readVideoArgs({ prompt: 'a whale', seconds: 6, size: '1280x720' })
    expect(videoSynthesisRequest(call, [], 'wan3.0-video-prime')).toEqual({
      model: 'wan3.0-video-prime',
      input: { prompt: 'a whale' },
      parameters: { resolution: '720P', duration: 6 },
    })
  })

  it('sends media slots in prompt-reference order', () => {
    const call = readVideoArgs({
      prompt: 'image 1 runs past video 1',
      images: ['https://cdn.test/a.png', 'https://cdn.test/b.png'],
      videos: ['https://cdn.test/run.mp4'],
    })
    const body = videoSynthesisRequest(call, [
      { type: 'reference_image', url: 'https://cdn.test/a.png' },
      { type: 'reference_image', url: 'https://cdn.test/b.png' },
      { type: 'reference_video', url: 'https://cdn.test/run.mp4' },
    ], 'wan3.0-video-prime')
    expect(body.input).toEqual({
      prompt: 'image 1 runs past video 1',
      media: [
        { type: 'reference_image', url: 'https://cdn.test/a.png' },
        { type: 'reference_image', url: 'https://cdn.test/b.png' },
        { type: 'reference_video', url: 'https://cdn.test/run.mp4' },
      ],
    })
  })

  it('sends the ratio and the audio switch when the call declares them', () => {
    const call = readVideoArgs({ prompt: 'a whale', ratio: '9:16', sound: false })
    expect(videoSynthesisRequest(call, [], 'wan3.0-video-prime').parameters)
      .toEqual({ resolution: '480P', duration: 5, ratio: '9:16', audio: false })
  })

  it('carries the smart duration through as -1', () => {
    const call = readVideoArgs({ prompt: 'a whale', seconds: 'auto' })
    expect(videoSynthesisRequest(call, [], 'wan3.0-video-prime').parameters)
      .toMatchObject({ duration: SMART_DURATION })
  })
})

describe('media references', () => {
  it.each([
    ['first_frame', 'image'],
    ['last_frame', 'image'],
    ['reference_image', 'image'],
    ['reference_video', 'video'],
    ['reference_audio', 'audio'],
  ] as const)('classifies the %s slot as %s', (type, kind) => {
    expect(mediaKindOf(type)).toBe(kind)
  })

  it.each([
    ['https://cdn.test/a.png', true],
    ['oss://bucket/a.png', true],
    ['data:image/png;base64,AAAA', true],
    ['/Users/me/画面.jpg', false],
  ])('classifies %s as hosted: %s', (value, expected) => {
    expect(isHostedReference(value)).toBe(expected)
  })

  it.each([
    ['/tmp/shot.JPG', 'image/jpeg'],
    ['/tmp/shot.png', 'image/png'],
    ['/tmp/shot.webp', 'image/webp'],
    ['/tmp/theme.mp3', undefined],
    ['/tmp/no-extension', undefined],
  ])('maps the image %s onto %s', (path, expected) => {
    expect(imageMediaTypeOf(path)).toBe(expected)
  })

  it('encodes bytes as a decodable data URL', () => {
    const bytes = new Uint8Array([1, 2, 3, 255])
    const url = dataUrlOf(bytes, 'image/png')
    expect(url.startsWith('data:image/png;base64,')).toBe(true)
    expect(Buffer.from(url.slice('data:image/png;base64,'.length), 'base64')).toEqual(Buffer.from(bytes))
  })
})

describe('direct media generation', () => {
  it.each(['null', '{', '{"data":false}'])('rejects a malformed model catalog %s before starting a task', async (body) => {
    const { calls } = mediaRoutes(() => { throw new Error('Unexpected generation') }, undefined, () => new Response(body))
    const { video } = await mount()
    await expect(video.execute({ prompt: 'a whale' })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(calls.filter(request => request.url === gatewayURL)).toHaveLength(0)
  })

  it.each([
    { default: 'false' }, { default: 1 }, { default: null }, { id: 123 }, { id: '  ' },
    { resolutions: '720P' }, { resolutions: {} }, { resolutions: ['720P', 12] }, { resolutions: ['  '] },
  ])('does not silently select or replace a malformed video model %j', async (fields) => {
    const { calls } = mediaRoutes(request => gatewayReceipt(request, 'video', 'queued'), undefined, () => Response.json({
      data: [
        { id: 'video-first', kind: 'video', default: true, ...fields },
        { id: 'video-second', kind: 'video', default: true },
      ],
    }))
    const { video } = await mount()
    await expect(video.execute({ prompt: 'a whale' })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(calls.filter(request => request.url === gatewayURL)).toHaveLength(0)
  })

  it('accepts a legacy video listing without optional choices and skips unrelated models', async () => {
    const { calls } = mediaRoutes(request => gatewayReceipt(request, 'video', 'queued'), undefined, () => Response.json({
      data: [null, { kind: 'audio', default: 'false' }, { id: 'video-first', kind: 'video' }],
    }))
    const { video } = await mount()
    const result: unknown = JSON.parse(String(await video.execute({ prompt: 'a whale' })))
    expect(result).toMatchObject({ model: 'video-first', status: 'queued' })
    expect(calls.filter(request => request.url === gatewayURL)).toHaveLength(1)
  })

  it('submits and polls a video on the gateway, saving its receipt and billing result', async () => {
    let reads = 0
    let id = ''
    const bodies: Record<string, unknown>[] = []
    mediaRoutes(async (request) => {
      if (request.method === 'GET') {
        expect(request.url).toBe(gatewayURL + '/' + id)
        if (++reads === 1) return gatewayReceipt(request, 'video', 'in_progress')
        return gatewayReceipt(request, 'video', 'completed', { data: [{ url: 'https://cdn.test/video.mp4' }] })
      }
      id = gatewayId(request)
      bodies.push(await request.json() as Record<string, unknown>)
      return gatewayReceipt(request, 'video', 'queued')
    })
    const { video, registered } = await mount()
    const answer: unknown = JSON.parse(String(await video.execute({ prompt: 'whale', title: '海上鲸鱼', seconds: 'auto', sound: false })))
    expect(bodies).toEqual([{ kind: 'video', model: 'video-first', prompt: 'whale',
      seconds: 5, resolution: '720P', sound: false, media: [] }])
    expect(answer).toMatchObject({ id, status: 'queued', billing: { status: 'authorized', net_amount: 0 } })
    const finish = await registered.find(item => item.name === 'video_get')!.execute({ id })
    expect(savedReceipt(finish)).toMatchObject({ id, billing: { status: 'charged', net_amount: 60 } })
    const file = savedReceipt(finish).data[0]!
    expect(file.workspace_path).toBe('生成素材/视频/海上鲸鱼-' + id + '.mp4')
    expect(await readFile(file.path, 'utf8')).toBe('movie')
    expect(String(finish)).not.toContain('https://')
    expect(reads).toBe(2)
    expect(bodies).toHaveLength(1)
  }, 15_000)

  it.each([
    { name: 'media_get', id: 'mc_other', status: 'completed' },
    { name: 'video_get', id: 'mc_old', status: ['completed'] },
  ])('refuses an unrelated or malformed legacy $name receipt before downloading', async ({ name, id, status }) => {
    const { calls } = mediaRoutes(() => payload({
      id, status, billing: { kind: 'video' }, data: [{ url: 'https://cdn.test/movie.mp4' }],
    }))
    const { registered } = await mount()
    const get = registered.find(tool => tool.name === name)!
    await expect(get.execute({ id: 'mc_old' })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(calls.map(r => [r.method, r.url])).toEqual([['GET', 'https://platform.test/auth-api/v0/dsh/media/generations/mc_old']])
  })

  it.each(['media_get', 'video_get'])('uses the website session only for legacy %s receipts', async (name) => {
    const { calls } = mediaRoutes((request) => {
      expect(request.headers.get('x-dsh-auth-token')).toBe('long-lived-device-session')
      return payload({ id: 'mc_old', status: 'completed', billing: { kind: 'video' }, data: [{ url: 'https://cdn.test/video.mp4' }] })
    })
    const { registered } = await mount()
    const result = await registered.find(tool => tool.name === name)!.execute({ id: 'mc_old' })
    expect(await readFile(savedReceipt(result).data[0]!.path, 'utf8')).toBe('movie')
    expect(calls.map(r => r.method + ' ' + r.url)).toEqual([
      'GET https://platform.test/auth-api/v0/dsh/media/generations/mc_old', 'GET https://cdn.test/video.mp4',
    ])
  })

  it('authenticates video content at the gateway and drops credentials on the CDN redirect', async () => {
    const id = 'gm_' + '7'.repeat(64)
    const content = 'https://gateway.test/v1/videos/safe_01/content'
    const { calls } = mediaRoutes((request) => {
      if (request.url === content) return new Response(null, { status: 302, headers: { location: 'https://cdn.test/movie.mp4' } })
      return gatewayReceipt(request, 'video', 'completed', { data: [{ video_task_id: 'safe_01' }] })
    })
    const { registered } = await mount()
    const result = await registered.find(tool => tool.name === 'media_get')!.execute({ id })
    expect(await readFile(savedReceipt(result).data[0]!.path, 'utf8')).toBe('movie')
    expect(calls.slice(-3).map(r => [r.url, r.headers.get('authorization')])).toEqual([
      [gatewayURL + '/' + id, 'Bearer gateway-key'], [content, 'Bearer gateway-key'], ['https://cdn.test/movie.mp4', null],
    ])
  })

  it('admits independent image calls together and reserves explicit output paths for exclusive execution', async () => {
    const { definitions } = await mount()
    const image = definitions.get('image_generate')!
    expect(image.isConcurrencySafe?.({ prompt: 'wave', n: 4 })).toBe(true)
    expect(image.isConcurrencySafe?.({ prompt: 'moon', output_dir: 'sky' })).toBe(true)
    expect(image.isConcurrencySafe?.({ prompt: 'moon', output_path: 'sky.png' })).toBe(false)
  })

  it.each([
    ['queued', 'queued', 'queued'],
    ['queued', 'in_progress', 'in_progress'],
    ['in_progress', 'in_progress', 'in_progress'],
    ['completed', 'queued', 'partial'],
    ['in_progress', 'completed', 'partial'],
  ] as const)('reports an unfinished image batch for %s and %s', async (first, second, status) => {
    const { mediaFiles } = await import('../src/saved-files.ts')
    const ids = [imageId('unfinished', 0), imageId('unfinished', 1)]
    const { calls } = mediaRoutes((request) => {
      const current = gatewayId(request) === ids[0] ? first : second
      return gatewayReceipt(request, 'image', current, current === 'completed' ? { data: [{ url: 'https://cdn.test/image.png' }] } : {})
    })
    const { registered } = await mount()
    const image = registered.find(tool => tool.name === 'image_generate')!
    const reply = String(await image.execute({ prompt: 'wave', n: 2 }, { callId: 'unfinished' }))
    const result: unknown = JSON.parse(reply)
    expect(result).toMatchObject({ status, results: [{ id: ids[0], status: first }, { id: ids[1], status: second }] })
    const files = mediaFiles({}, reply)
    expect(files?.incomplete).toBe(true)
    expect(files?.savedFiles).toHaveLength(status === 'partial' ? 1 : 0)
    expect(calls.filter(r => r.url === gatewayURL).map(gatewayId).toSorted()).toEqual(ids.toSorted())
  })

  it('starts four images together and preserves output order across out-of-order replies', async () => {
    const ids = Array.from({ length: 4 }, (_, i) => imageId('image-batch', i))
    const replies = ids.map(() => Promise.withResolvers<undefined>())
    const posted: string[] = []
    mediaRoutes(async (request) => {
      expect(await request.json()).toEqual({ kind: 'image', model: 'image-second', prompt: 'wave', n: 1 })
      const index = ids.indexOf(gatewayId(request))
      posted.push(gatewayId(request))
      if (posted.length === 4) replies[3]!.resolve(undefined)
      await replies[index]!.promise
      replies[index - 1]?.resolve(undefined)
      return gatewayReceipt(request, 'image', 'completed', { model: 'image-second', data: [{ url: 'https://cdn.test/image.png' }] })
    })
    const first = await mount({ imageModel: 'image-second' })
    const tool = first.registered.find(item => item.name === 'image_generate')!
    const result = await tool.execute({ prompt: 'wave', n: 4 }, { callId: 'image-batch' })
    expect(JSON.parse(String(result))).toMatchObject({ status: 'completed', results: ids.map(id => ({ id })) })
    expect(posted.toSorted()).toEqual(ids.toSorted())
    for (const id of ids) expect(result).toContain('wave-' + id + '.png')
  })

  it('uses one stable key per selected image across tool replays, then rejects a delisted preference', async () => {
    const ids: string[] = []
    mediaRoutes(async (request) => {
      expect(await request.json()).toEqual({ kind: 'image', model: 'image-second', prompt: 'wave', n: 1 })
      ids.push(gatewayId(request))
      return gatewayReceipt(request, 'image', 'completed', { model: 'image-second', data: [{ url: 'https://cdn.test/image.png' }] })
    })
    const first = await mount({ imageModel: 'image-second' })
    const tool = first.registered.find(item => item.name === 'image_generate')!
    const run = () => tool.execute({ prompt: 'wave', n: 2 }, { callId: 'image-batch' })
    const result = await run()
    expect(ids).toHaveLength(2)
    expect(ids[0]).not.toBe(ids[1])
    for (const id of ids) expect(result).toContain('wave-' + id + '.png')
    expect(await run()).toEqual(result)
    expect(ids.slice(2).toSorted()).toEqual(ids.slice(0, 2).toSorted())
    const second = await mount({ imageModel: 'retired' })
    await expect(second.registered.find(item => item.name === 'image_generate')!.execute({ prompt: 'wave' })).rejects.toThrow('已下架')
    expect(ids).toHaveLength(4)
  })

  it('shares two slots across prompts and lets another batch finish while a cover stays in flight', async () => {
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let active = 0
    let peak = 0
    mediaRoutes(async (request) => {
      peak = Math.max(peak, ++active)
      if (gatewayId(request) === imageId('cover', 0)) {
        started.resolve(undefined)
        await release.promise
      } else {
        expect(await request.json()).toMatchObject({ prompt: 'moon' })
      }
      active--
      return gatewayReceipt(request, 'image', 'completed', { data: [{ url: 'https://cdn.test/image.png' }] })
    })
    const { registered } = await mount({ maxConcurrentImages: 2 })
    const tool = registered.find(item => item.name === 'image_generate')!
    const cover = tool.execute({ prompt: 'sun' }, { callId: 'cover' })
    try {
      await started.promise
      const batch = await tool.execute({ prompt: 'moon', n: 3 }, { callId: 'body' })
      expect(JSON.parse(String(batch))).toMatchObject({ status: 'completed' })
      expect(peak).toBe(2)
      expect(active).toBe(1)
    } finally {
      release.resolve(undefined)
      await cover
    }
  })

  it('cancels a running image and removes queued images before dispatch', async () => {
    const controller = new AbortController()
    const reason = new Error('cancel image batch')
    const { calls } = mediaRoutes((request) => {
      controller.abort(reason)
      request.signal.throwIfAborted()
      return gatewayReceipt(request, 'image', 'completed')
    })
    const { registered } = await mount({ maxConcurrentImages: 1 })
    const tool = registered.find(item => item.name === 'image_generate')!
    const run = tool.execute({ prompt: 'moon', n: 4 }, { callId: 'moon', signal: controller.signal })
    await expect(run).rejects.toBe(reason)
    expect(calls.filter(r => r.url === gatewayURL).map(gatewayId)).toEqual([imageId('moon', 0)])
  })

  it('reports each outstanding image ID on timeout without replaying submissions', async () => {
    const started = Promise.withResolvers<undefined>()
    const ids: string[] = []
    mediaRoutes((request) => {
      ids.push(gatewayId(request))
      if (ids.length === 2) started.resolve(undefined)
      return new Promise<Response>((_, reject) => {
        request.signal.addEventListener('abort', () => {
          const reason: unknown = request.signal.reason
          reject(reason instanceof Error ? reason : new Error('image request aborted'))
        }, { once: true })
      })
    })
    const { registered } = await mount()
    const tool = registered.find(item => item.name === 'image_generate')!
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const run = tool.execute({ prompt: 'cloud', n: 2 }, { callId: 'cloud' })
      const checked = expect(run).rejects.toMatchObject({ code: 'TIMEOUT' })
      await started.promise
      await vi.advanceTimersByTimeAsync(180_000)
      await checked
      await expect(run).rejects.toThrow('media_get')
      expect(ids).toHaveLength(2)
      for (const id of ids) await expect(run).rejects.toThrow(id)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps successful siblings and recovers an uncertain first image with its receipt alone', async () => {
    const ids = [0, 1, 2].map(i => imageId('river', i))
    const { calls } = mediaRoutes((request) => {
      if (request.method === 'POST' && gatewayId(request) === ids[0]) throw new Error('connection lost')
      return gatewayReceipt(request, 'image', 'completed', { data: [{ url: 'https://cdn.test/image.png' }] })
    })
    const { registered } = await mount()
    const tool = registered.find(item => item.name === 'image_generate')!
    const result = await tool.execute({ prompt: 'river', n: 3 }, { callId: 'river' })
    const batch = JSON.parse(String(result)) as { error: string; failures: { index: number; error: string }[] }
    expect(batch).toMatchObject({ status: 'partial', results: [{ id: ids[1] }, { id: ids[2] }], failures: [{ index: 1 }] })
    expect(batch.error).toContain('第1张：')
    expect(batch.error).toContain('media_get')
    expect(batch.failures[0]!.error).toContain(ids[0])
    const get = registered.find(item => item.name === 'media_get')!
    const recovered = savedReceipt(await get.execute({ id: ids[0] }))
    expect(await readFile(recovered.data[0]!.path, 'utf8')).toBe('picture')
    expect(calls.filter(r => r.url === gatewayURL).map(gatewayId).toSorted()).toEqual(ids.toSorted())
  })

  it('does not submit queued images or download the first response after an account switch', async () => {
    const { calls } = mediaRoutes((request) => {
      bundle.switchAccount()
      return gatewayReceipt(request, 'image', 'completed', { data: [{ url: 'https://cdn.test/image.png' }] })
    })
    const bundle = await mount({ maxConcurrentImages: 1 })
    const tool = bundle.registered.find(item => item.name === 'image_generate')!
    await expect(tool.execute({ prompt: 'wave', n: 2 })).rejects.toMatchObject({ code: 'ABORTED' })
    expect(calls.filter(r => !r.url.startsWith('https://platform.test/')).map(r => r.url)).toEqual([gatewayURL])
  })

  it('rechecks ownership before using a saved file after an account switch', async () => {
    const { calls } = mediaRoutes((request) => {
      if (request.method === 'GET') return Response.json({ error: { code: 'not_found' } }, { status: 404 })
      return gatewayReceipt(request, 'image', 'completed', { data: [{ url: 'https://cdn.test/image.png' }] })
    })
    const bundle = await mount()
    const image = bundle.registered.find(tool => tool.name === 'image_generate')!
    const get = bundle.registered.find(tool => tool.name === 'media_get')!
    const { id } = savedReceipt(await image.execute({ prompt: 'water' }))
    bundle.switchAccount()
    await expect(get.execute({ id })).rejects.toThrow()
    expect(calls.filter(r => r.url.startsWith(gatewayURL)).map(r => [r.url, r.headers.get('authorization')])).toEqual([
      [gatewayURL, 'Bearer gateway-key'], [gatewayURL + '/' + id, 'Bearer other-key'],
    ])
  })

  it.each([
    { held: undefined, code: 'ACCOUNT_QUOTA' },
    { held: 60, code: 'ACCOUNT_QUOTA_HELD' },
  ])('recovers a paid video after restart under $code without generating on the receipt token', async ({ held, code }) => {
    const { calls, exhaustBalance } = mediaRoutes((request) => {
      if (request.method === 'POST') return gatewayReceipt(request, 'video', 'queued')
      return gatewayReceipt(request, 'video', 'completed', { data: [{ url: 'https://cdn.test/last.mp4' }] })
    })
    const first = await mount()
    const { id } = savedReceipt(await first.video.execute({ prompt: 'river', output_path: 'last.mp4' }))
    exhaustBalance(held)
    const restart = calls.length
    const second = await mount({ root: first.root })
    const get = second.registered.find(tool => tool.name === 'media_get')!
    const result = savedReceipt(await get.execute({ id }))
    expect(result.id).toBe(id)
    expect(await readFile(join(first.root, 'last.mp4'), 'utf8')).toBe('movie')
    const paths = calls.slice(restart).map(r => new URL(r.url).pathname)
    expect(paths).toContain('/auth-api/v0/dsh/model_key')
    expect(paths).toContain('/auth-api/v0/dsh/model_token')
    await expect(second.video.execute({ prompt: 'new video' })).rejects.toMatchObject({ code })
    expect(calls.filter(r => r.url.includes('/media/')).map(r => [r.method, r.url])).toEqual([
      ['POST', gatewayURL], ['GET', gatewayURL + '/' + id],
    ])
  })

  it.each([
    [0xffff_ffff, 0xffff_ffff, true],
    [0x7fff_ffbf, 0x7fff_ff9b, false],
    [40, 4, false],
  ] as const)('saves complete PCM WAV lengths for a RIFF header of %i', async (riff, data, metadata) => {
    const bytes = Buffer.from('524946460000000057415645666d74201000000001000100c05d000080bb000002001000'
      + (metadata ? '4c4953540300000061626300' : '') + '646174610000000001000200', 'hex')
    bytes.writeUInt32LE(riff, 4)
    bytes.writeUInt32LE(data, bytes.length - 8)
    mediaRoutes(async request => gatewayReceipt(request, 'audio', 'completed', {
      data: [{ content_type: 'audio/wav', audio_base64: bytes.toString('base64') }],
    }))
    const { registered } = await mount()
    const tool = registered.find(item => item.name === 'audio_generate')!
    const result = savedReceipt(await tool.execute({ text: 'hello' }))
    bytes.writeUInt32LE(bytes.length - 8, 4)
    bytes.writeUInt32LE(4, bytes.length - 8)
    expect(await readFile(result.data[0]!.path)).toEqual(bytes)
  })

  it('materializes binary speech and returns an actionable provider error', async () => {
    let failed = false
    mediaRoutes(async (request) => {
      expect(await request.json()).toEqual({ kind: 'audio', model: 'audio-first', input: 'hello' })
      if (failed) return gatewayReceipt(request, 'audio', 'failed', { error: '音色不可用' })
      return gatewayReceipt(request, 'audio', 'completed', { data: [{ content_type: 'audio/mpeg', audio_base64: 'bXAz' }] })
    })
    const { registered } = await mount()
    const tool = registered.find(item => item.name === 'audio_generate')!
    const result = savedReceipt(await tool.execute({ text: 'hello' }))
    expect(await readFile(result.data[0]!.path, 'utf8')).toBe('mp3')
    expect(result.data[0]!.audio_base64).toBeUndefined()
    failed = true
    await expect(tool.execute({ text: 'hello' })).rejects.toThrow('音色不可用')
  })

  it('reads a local first frame and sends it as a first_frame data URL', async () => {
    const bytes = new Uint8Array([9, 8, 7])
    const bodies: Record<string, unknown>[] = []
    mediaRoutes(async (request) => {
      bodies.push(await request.json() as Record<string, unknown>)
      return gatewayReceipt(request, 'video', 'queued')
    })
    const { video, root } = await mount()
    await writeFile(join(root, 'character.jpg'), bytes)
    await video.execute({ prompt: 'the character runs', firstFrame: 'character.jpg' })
    const input = bodies[0]!
    expect(input.media).toEqual([{
      type: 'first_frame',
      url: 'data:image/jpeg;base64,' + Buffer.from(bytes).toString('base64'),
    }])
  })

  it.each([402, 429])('on HTTP %i preserves the gateway key without resubmitting when running tasks reserve the balance', async (status) => {
    const { calls } = mediaRoutes(() => Response.json({ error: { code: 'ACCOUNT_QUOTA_HELD' } }, { status }))
    const { video, refreshUsage } = await mount()
    const generate = () => video.execute({ prompt: 'a whale', seconds: 5 })
    await expect(generate()).rejects.toMatchObject({
      code: 'ACCOUNT_QUOTA_HELD', failure: { status }, message: expect.stringContaining('占用') as string,
    })
    expect(calls.filter(r => r.url.includes('/media/')).map(r => r.url)).toEqual([gatewayURL])
    await expect(generate()).rejects.toMatchObject({ code: 'ACCOUNT_QUOTA_HELD' })
    expect(calls.filter(r => r.url.endsWith('/model_key'))).toHaveLength(1)
    expect(refreshUsage).not.toHaveBeenCalled()
  })

  it('refreshes the account on gateway quota rejection without a second submission', async () => {
    const { calls } = mediaRoutes(() => Response.json({ error: { code: 'ACCOUNT_QUOTA' } }, { status: 402 }))
    const { video, refreshUsage } = await mount()
    const call = video.execute({ prompt: 'a whale', seconds: 5 })
    await expect(call).rejects.toMatchObject({ code: 'ACCOUNT_QUOTA', failure: { status: 402 } })
    await expect(call).rejects.toThrow('额度不足')
    expect(refreshUsage).toHaveBeenCalledWith('long-lived-device-session')
    expect(calls.filter(r => r.url.includes('/media/')).map(r => r.url)).toEqual([gatewayURL])
  })

  it.each(['lost response', 'mismatched ID', 'billing pending'])('keeps the original ID on %s and never retries through the website', async (failure) => {
    const { calls } = mediaRoutes((request) => {
      if (failure === 'lost response') throw new Error('network lost')
      if (failure === 'billing pending') return Response.json({ error: { code: 'billing_pending' } }, { status: 503 })
      return gatewayReceipt(request, 'video', 'completed', { id: 'gm_' + 'f'.repeat(64), data: [{ url: 'https://cdn.test/other.mp4' }] })
    })
    const { video } = await mount()
    const call = video.execute({ prompt: 'a whale' })
    await expect(call).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    await expect(call).rejects.toThrow('media_get')
    await expect(call).rejects.toThrow(gatewayId(calls.find(r => r.url === gatewayURL)!))
    expect(calls.filter(r => r.url.includes('/media/') || r.url.includes('cdn.test')).map(r => r.url)).toEqual([gatewayURL])
  })

  it.each([
    [409, 'idempotency_conflict', '原回执编号'],
    [503, 'media_unavailable', '暂不可用'],
    [404, 'gateway_rejected', '暂不可用'],
  ] as const)('does not resubmit or suggest a new receipt on %s/%s', async (status, code, message) => {
    const { calls } = mediaRoutes(() => Response.json({ error: { code } }, { status }))
    const { video } = await mount()
    await expect(video.execute({ prompt: 'a whale' })).rejects.toThrow(message)
    expect(calls.filter(r => r.url.includes('/media/')).map(r => r.url)).toEqual([gatewayURL])
  })

  it('reports a missing receipt without triggering another generation', async () => {
    const { calls } = mediaRoutes(() => Response.json({ error: { code: 'not_found' } }, { status: 404 }))
    const { registered } = await mount()
    const tool = registered.find(item => item.name === 'media_get')!
    await expect(tool.execute({ id: 'gm_' + 'a'.repeat(64) })).rejects.toThrow('核对登录账号和原回执编号')
    expect(calls.filter(r => r.url.includes('/media/')).map(r => r.method)).toEqual(['GET'])
  })

  it.each([
    { firstFrame: 'http://cdn.test/private.jpg' },
    { firstFrame: 'data:text/plain;base64,YQ==' },
    { videos: ['data:video/mp4;base64,YQ=='] },
  ])('rejects unsupported references before sending a generation', async (input) => {
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('unexpected request') })
    const { video } = await mount()
    await expect(video.execute({ prompt: 'a whale', ...input })).rejects.toThrow('参考素材')
    expect(request).not.toHaveBeenCalled()
  })

  it('refuses a local reference video, which the gateway fetches by URL only', async () => {
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('unexpected request') })
    const { video } = await mount()
    await expect(video.execute({ prompt: 'restyle the shot', videos: ['/tmp/shot.mp4'] }))
      .rejects.toThrow('only images are read from local files')
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects a local image without a supported extension before any request', async () => {
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('unexpected request') })
    const { video } = await mount()
    await expect(video.execute({ prompt: 'the character runs', firstFrame: '/tmp/character.tiff' }))
      .rejects.toThrow('local .jpg/.png/.webp/.bmp file')
    expect(request).not.toHaveBeenCalled()
  })
})

describe('workspace media delivery', () => {
  it.each(['create', 'reuse', 'index'])('never records a file replaced during %s as the generated asset', async (mode) => {
    const { rename } = await import('node:fs/promises')
    const { calls } = mediaRoutes(request => gatewayReceipt(request, 'image', 'completed', {
      data: [{ url: 'https://cdn.test/image.png' }],
    }))
    const { registered, ctx, root } = await mount()
    const path = join(root, 'same.png')
    const replacement = join(root, 'other.png')
    await writeFile(replacement, 'changed')
    const files = ctx.get('fs')!
    if (mode === 'create') {
      const write = files.writeBytes.bind(files)
      vi.spyOn(files, 'writeBytes').mockImplementation(async (...args) => {
        const outcome = await write(...args)
        if (args[0].displayPath === path) await rename(replacement, path)
        return outcome
      })
    } else if (mode === 'index') {
      const write = files.writeText.bind(files)
      vi.spyOn(files, 'writeText').mockImplementation(async (...args) => {
        if (args[1].includes('"path":"same.png"')) await rename(replacement, path)
        return write(...args)
      })
    } else {
      await writeFile(path, 'picture')
      const read = files.readBytes.bind(files)
      vi.spyOn(files, 'readBytes').mockImplementation(async (...args) => {
        const bytes = await read(...args)
        if (args[0].displayPath === path) await rename(replacement, path)
        return bytes
      })
    }
    const image = registered.find(tool => tool.name === 'image_generate')!
    await expect(image.execute({ prompt: 'wave', output_path: 'same.png' }, { callId: 'replaced' }))
      .rejects.toMatchObject({ code: 'MEDIA_SAVE_INCOMPLETE' })
    const next = await mount({ root })
    const get = next.registered.find(tool => tool.name === 'media_get')!
    const id = imageId('replaced', 0)
    const recovered = savedReceipt(await get.execute({ id }))
    expect(recovered.data[0]!.workspace_path).toMatch(/^same-[a-f0-9]{12}\.png$/u)
    expect(await readFile(recovered.data[0]!.path, 'utf8')).toBe('picture')
    expect(await readFile(path, 'utf8')).toBe('changed')
    expect(savedReceipt(await get.execute({ id }))).toEqual(recovered)
    expect(calls.filter(r => r.url === gatewayURL)).toHaveLength(1)
    expect(calls.filter(r => r.url === 'https://cdn.test/image.png')).toHaveLength(2)
  })

  it('reopens a pending task in a new plugin instance, saves every output to the original destination, and reuses it offline', async () => {
    let posted = 0
    let downloads = 0
    const { fetcher } = mediaRoutes((req) => {
      if (req.method === 'POST') {
        posted++
        return gatewayReceipt(req, 'video', 'queued')
      }
      return gatewayReceipt(req, 'video', 'completed', {
        data: [{ url: 'https://cdn.test/1.mp4?secret=example' }, { url: 'https://cdn.test/2.mp4' }] })
    }, (req) => {
      downloads++
      return new Response(new URL(req.url).pathname, { headers: { 'content-type': 'video/mp4' } })
    })
    const first = await mount()
    const { id } = savedReceipt(await first.video.execute({ prompt: 'river', output_path: '客户 素材/河边#01 50%.mp4' }))
    const second = await mount({ root: first.root })
    const get = second.registered.find(tool => tool.name === 'media_get')!
    const receipt = savedReceipt(await get.execute({ id }))
    expect(receipt.data.map(f => f.workspace_path)).toEqual(['客户 素材/河边#01 50%.mp4', '客户 素材/河边#01 50%-2.mp4'])
    expect(receipt.data[0]!.markdown).toBe('[视频](<./客户 素材/河边%2301 50%25.mp4>)')
    expect(await readFile(receipt.data[1]!.path, 'utf8')).toBe('/2.mp4')
    expect(JSON.stringify(receipt)).not.toContain('cdn.test')
    expect(savedReceipt(await get.execute({ id }))).toEqual(receipt)
    expect(posted).toBe(1)
    expect(downloads).toBe(2)
    fetcher.mockRestore()
  })

  it('reports a failed download with the existing ID, retries without another charge, and keeps a colliding user file', async () => {
    let posted = 0
    let getAsset = 0
    let id = ''
    mediaRoutes((req) => {
      if (req.method === 'POST') {
        posted++
        id = gatewayId(req)
      }
      return gatewayReceipt(req, 'image', 'completed', { data: [{ url: 'https://cdn.test/image.png' }] })
    }, () => ++getAsset === 1 ? new Response('error', { status: 400 }) : new Response('image', { headers: { 'content-type': 'image/png' } }))
    const bundle = await mount()
    const tool = bundle.registered.find(x => x.name === 'image_generate')!
    await writeFile(join(bundle.root, '个人.png'), 'user')
    await expect(tool.execute({ prompt: 'sun', output_path: '个人.png' })).rejects.toThrow(/gm_[a-f0-9]{64}.*HTTP 400.*media_get/u)
    const get = bundle.registered.find(x => x.name === 'media_get')!
    const receipt = savedReceipt(await get.execute({ id }))
    expect(receipt.data[0]!.workspace_path).toMatch(/^个人-[a-f0-9]+\.png$/u)
    expect(await readFile(receipt.data[0]!.path, 'utf8')).toBe('image')
    expect(await readFile(join(bundle.root, '个人.png'), 'utf8')).toBe('user')
    expect(posted).toBe(1)
  })

  it.each(['https://127.0.0.1/private', 'https://[::1]/private', 'https://host.internal/private',
    'https://localhost./private', 'http://cdn.test/private'])('blocks an unsafe download redirect to %s', async (location) => {
    const asset = vi.fn(() => new Response(null, { status: 302, headers: { location } }))
    mediaRoutes(req => gatewayReceipt(req, 'image', 'completed', { data: [{ url: 'https://cdn.test/asset' }] }), asset)
    const { registered } = await mount()
    await expect(registered.find(x => x.name === 'image_generate')!.execute({ prompt: 'sky' }))
      .rejects.toThrow(/gm_[a-f0-9]{64}.*HTTPS.*media_get/u)
    expect(asset).toHaveBeenCalledTimes(1)
  })

  it.each([
    { 'content-type': 'text/html' },
    { 'content-type': 'image/png', 'content-length': '900' },
  ])('does not publish an error page or truncated file', async (headers) => {
    const { calls } = mediaRoutes(req => gatewayReceipt(req, 'image', 'completed', { data: [{ url: 'https://cdn.test/asset' }] }),
      () => new Response('bad', { headers }))
    const { registered, root } = await mount()
    await expect(registered.find(x => x.name === 'image_generate')!.execute({ prompt: 'rose' }))
      .rejects.toThrow(/gm_[a-f0-9]{64}.*media_get/u)
    const id = gatewayId(calls.find(r => r.url === gatewayURL)!)
    await expect(readFile(join(root, '生成素材', '图片', 'rose-' + id + '.png'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['html', 'base64', 'identity', 'zero', 'short PNG'])('retries %s content under the original receipt without caching it', async (mode) => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    const page = Buffer.from('\ufeff \r\n<!DoCTYpe html><html><title>Error</title></html>')
    let attempts = 0
    const { calls } = mediaRoutes((req) => {
      attempts++
      const asset = mode === 'base64' && attempts === 1 ? { b64_json: page.toString('base64') } : { url: 'https://cdn.test/asset.png' }
      return gatewayReceipt(req, 'image', 'completed', { data: [asset] })
    }, () => {
      const headers = { 'content-type': 'image/png' }
      if (attempts > 1) return new Response(png, { headers })
      if (mode === 'identity') return new Response(png, { headers: { ...headers, 'content-encoding': 'Identity', 'content-length': '900' } })
      if (mode === 'zero') return new Response(png, { headers: { ...headers, 'content-length': '0' } })
      if (mode === 'short PNG') return new Response(png.subarray(0, -4), { headers })
      return new Response(page, { headers })
    })
    const { registered, root } = await mount()
    const get = registered.find(x => x.name === 'media_get')!
    const args = { id: 'gm_' + 'e'.repeat(64), output_path: 'asset.png' }
    await expect(get.execute(args)).rejects.toMatchObject({ code: 'MEDIA_SAVE_INCOMPLETE' })
    await expect(readFile(join(root, 'asset.png'))).rejects.toMatchObject({ code: 'ENOENT' })
    const file = savedReceipt(await get.execute(args)).data[0]!
    expect(await readFile(file.path)).toEqual(png)
    expect(savedReceipt(await get.execute(args)).data[0]).toEqual(file)
    expect(calls.filter(r => r.url === gatewayURL)).toHaveLength(0)
    expect(calls.filter(r => r.url.startsWith('https://cdn.test/'))).toHaveLength(mode === 'base64' ? 1 : 2)
  })

  it('rejects read-only, parent traversal, internal runtime directories and escaping symlinks before any billable POST', async () => {
    const send = vi.fn(() => payload({}))
    mediaRoutes(send)
    const readonly = await mount({ readOnly: true })
    await expect(readonly.video.execute({ prompt: 'boat' })).rejects.toThrow('写入权限')
    const live = await mount()
    const tool = live.registered.find(x => x.name === 'audio_generate')!
    for (const folder of ['../escape', '.dsh/private', '/absolute']) {
      await expect(tool.execute({ text: 'hello', output_dir: folder })).rejects.toThrow()
    }
    await symlink(tmpdir(), join(live.root, 'outside'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(tool.execute({ text: 'hello', output_dir: 'outside/sub' })).rejects.toThrow('当前会话工作区')
    expect(send).not.toHaveBeenCalled()
  })
})

describe('media handoff after a late lookup failure on a depleted account', () => {
  it.each([
    { route: 'receipt', status: 401, action: 'switch' }, { route: 'receipt', status: 403, action: 'switch' },
    { route: 'video', status: 401, action: 'switch' }, { route: 'video', status: 403, action: 'switch' },
    { route: 'receipt', status: 401, action: 'cancel' }, { route: 'video', status: 401, action: 'cancel' },
    { route: 'receipt', status: 401, action: 'regrant' }, { route: 'video', status: 401, action: 'regrant' },
    { route: 'receipt', status: 401, action: 'cleared' }, { route: 'video', status: 401, action: 'cleared' },
    { route: 'receipt', status: 401, action: 'same' }, { route: 'video', status: 401, action: 'same' },
  ])('only evicts a matching JWT on late $route HTTP $status ($action)', async ({ route, status, action }) => {
    const started = Promise.withResolvers<undefined>()
    const late = Promise.withResolvers<Response>()
    const id = 'gm_' + '1'.repeat(64)
    const next = 'gm_' + '2'.repeat(64)
    const { calls, exhaustBalance } = mediaRoutes((request) => {
      if (gatewayId(request) === next) return gatewayReceipt(request, 'image', 'failed', { error: 'second-login-result' })
      if (route === 'video' && !request.url.endsWith('/content')) {
        return gatewayReceipt(request, 'video', 'completed', { data: [{ video_task_id: 'first-task' }] })
      }
      started.resolve(undefined)
      return late.promise
    })
    exhaustBalance()
    const host = await mount()
    const get = host.registered.find(item => item.name === 'media_get')!
    const controller = new AbortController()
    const pending = get.execute({ id, output_path: 'private.mp4' }, { signal: controller.signal })
    await started.promise
    if (action === 'regrant' || action === 'cleared') host.ctx.emit('deepseek-account/signed-out')
    if (action === 'switch' || action === 'regrant') {
      if (action === 'switch') host.switchAccount()
      await expect(get.execute({ id: next })).rejects.toThrow('second-login-result')
    }
    if (action === 'cancel') controller.abort()
    late.resolve(new Response(null, { status }))
    if (action === 'same') {
      await expect(pending).rejects.toMatchObject({ code: route === 'receipt' ? 'ACCOUNT_TOKEN_INVALID' : 'MEDIA_SAVE_INCOMPLETE' })
    } else {
      await expect(pending).rejects.not.toThrow(/gm_|private/u)
      if (action !== 'cancel') await expect(pending).rejects.toMatchObject({ code: 'ABORTED' })
      else await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    }
    await expect(get.execute({ id: next })).rejects.toThrow('second-login-result')
    await expect(readFile(join(host.root, 'private.mp4'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(calls.filter(r => r.url === gatewayURL)).toHaveLength(0)
    expect(calls.filter(r => r.url.endsWith('/model_token'))).toHaveLength(action === 'cancel' ? 1 : 2)
  })
})

describe('media login isolation', () => {
  const id = 'gm_' + 'e'.repeat(64)
  const picture = { url: 'https://cdn.test/asset.png' }
  const bytes = (data: string) => new Response(data, { headers: { 'content-type': 'image/png' } })
  const completed = (req: Request) => gatewayReceipt(req, 'image', 'completed', { data: [picture] })
  const tool = (host: Awaited<ReturnType<typeof mount>>, name: string) => host.registered.find(item => item.name === name)!
  const submitted = (calls: Request[]) => calls.filter(r => r.url === gatewayURL && r.method === 'POST')
  const downloaded = (calls: Request[]) => calls.filter(r => r.url.startsWith('https://cdn.test/'))

  it.each(['generate', 'media_get', 'video_get', 'website', 'quota'])('stops %s after the login changes during a download', async (route) => {
    let first = true
    const receipt = route === 'website' ? 'mc_old' : id
    const { calls, exhaustBalance } = mediaRoutes(req => route === 'website'
      ? payload({ id: receipt, billing: { kind: 'image' }, status: 'completed', data: [picture] })
      : completed(req), () => {
      if (first) host.switchAccount()
      first = false
      return bytes('original')
    })
    if (route === 'quota') exhaustBalance()
    const host = await mount()
    const file = 'private.png'
    const lookup = route === 'video_get' ? route : 'media_get'
    const run = route === 'generate'
      ? tool(host, 'image_generate').execute({ prompt: 'private', output_path: file }, { callId: 'original' })
      : tool(host, lookup).execute({ id: receipt, output_path: file })
    await expect(run).rejects.toMatchObject({ code: 'ABORTED' })
    await expect(run).rejects.not.toThrow(/private|cdn[.]test/u)
    await expect(readFile(join(host.root, file))).rejects.toMatchObject({ code: 'ENOENT' })
    const restored = await mount({ root: host.root })
    const original = route === 'generate' ? imageId('original', 0) : receipt
    const result = savedReceipt(await tool(restored, 'media_get').execute({ id: original }))
    expect(result.id).toBe(original)
    expect(await readFile(join(host.root, file), 'utf8')).toBe('original')
    expect(submitted(calls)).toHaveLength(route === 'generate' ? 1 : 0)
    expect(downloaded(calls)).toHaveLength(2)
  })

  it('rejects a receipt obtained with a shared token value after the device grant changes', async () => {
    const { calls, exhaustBalance } = mediaRoutes((req) => {
      host.switchAccount()
      return completed(req)
    })
    exhaustBalance()
    const host = await mount()
    await expect(tool(host, 'media_get').execute({ id })).rejects.toMatchObject({ code: 'ABORTED' })
    expect(calls.filter(r => r.url.endsWith('/model_token'))).toHaveLength(1)
    expect(downloaded(calls)).toHaveLength(0)
    expect(submitted(calls)).toHaveLength(0)
  })

  it('does not disclose a completed sibling when a later download changes the account', async () => {
    let count = 0
    const { calls } = mediaRoutes(completed, () => {
      if (++count === 2) host.switchAccount()
      return bytes('original')
    })
    const host = await mount({ maxConcurrentImages: 1 })
    const run = tool(host, 'image_generate').execute({ prompt: 'private', n: 3 }, { callId: 'batch' })
    await expect(run).rejects.toMatchObject({ code: 'ABORTED' })
    await expect(run).rejects.not.toThrow(/private|cdn[.]test|gm_/u)
    expect(submitted(calls).map(gatewayId)).toEqual([imageId('batch', 0), imageId('batch', 1)])
    expect(downloaded(calls)).toHaveLength(2)
  })

  it('withholds the result across a switch during a write without deleting the signed-in user’s file', async () => {
    const { calls } = mediaRoutes(completed)
    const host = await mount()
    const files = host.ctx.get('fs')!
    const write = files.writeBytes.bind(files)
    const path = join(host.root, 'private.png')
    vi.spyOn(files, 'writeBytes').mockImplementation(async (...args) => {
      const result = await write(...args)
      if (args[0].displayPath === path) host.switchAccount()
      return result
    })
    const run = tool(host, 'image_generate').execute({ prompt: 'private', output_path: 'private.png' }, { callId: 'once' })
    await expect(run).rejects.toMatchObject({ code: 'ABORTED' })
    await expect(run).rejects.not.toThrow(/private|cdn[.]test/u)
    expect(await readFile(path, 'utf8')).toBe('picture')
    const restored = await mount({ root: host.root })
    const again = savedReceipt(await tool(restored, 'media_get').execute({ id: imageId('once', 0) }))
    expect(again.data[0]?.path).toBe(path)
    expect(submitted(calls)).toHaveLength(1)
  })

  it('converges on a concurrent receipt recovery after the user edits the original file', async () => {
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let downloads = 0
    const { calls } = mediaRoutes(completed, async () => {
      if (++downloads === 2) {
        started.resolve(undefined)
        await release.promise
      }
      return bytes('original')
    })
    const host = await mount()
    const get = tool(host, 'media_get')
    const original = savedReceipt(await get.execute({ id, output_path: 'private.png' }))
    const path = original.data[0]!.path
    await writeFile(path, 'user edit')
    const pending = get.execute({ id })
    await started.promise
    const recovered = await get.execute({ id }).finally(() => { release.resolve(undefined) })
    expect(savedReceipt(await pending)).toEqual(savedReceipt(recovered))
    expect(savedReceipt(await get.execute({ id }))).toEqual(savedReceipt(recovered))
    const local = savedReceipt(recovered).data[0]!
    expect(local.workspace_path).toMatch(/^private-[a-f0-9]{12}\.png$/u)
    expect(await readFile(local.path, 'utf8')).toBe('original')
    expect(await readFile(path, 'utf8')).toBe('user edit')
    expect(downloaded(calls)).toHaveLength(3)
    expect(submitted(calls)).toHaveLength(0)
  })

  it('does not reuse another owner’s destination or bytes for the same workspace and receipt id', async () => {
    let source = 'first'
    const { calls } = mediaRoutes(completed, () => bytes(source))
    const host = await mount()
    const get = tool(host, 'media_get')
    const original = savedReceipt(await get.execute({ id, output_path: 'private.png' }))
    host.switchAccount()
    source = 'second'
    const other = savedReceipt(await get.execute({ id }))
    expect(other.data[0]?.workspace_path).not.toContain('private')
    expect(await readFile(other.data[0]!.path, 'utf8')).toBe('second')
    expect(await readFile(original.data[0]!.path, 'utf8')).toBe('first')
    expect(downloaded(calls)).toHaveLength(2)
    expect(submitted(calls)).toHaveLength(0)
  })

  it.each(['media_get', 'video_get'])('binds %s before the workspace lookup', async (name) => {
    const { calls } = mediaRoutes(completed)
    const host = await mount()
    vi.spyOn(host.ctx.workingDirectory, 'ensure').mockImplementationOnce(async () => {
      host.switchAccount()
      return host.root
    })
    await expect(tool(host, name).execute({ id })).rejects.toMatchObject({ code: 'ABORTED' })
    expect(calls.filter(r => r.url.startsWith(gatewayURL))).toHaveLength(0)
    expect(calls.filter(r => r.headers.get('x-dsh-auth-token') === 'other-device-session')).toHaveLength(0)
  })

  it.each(['completed', 'queued'])('never follows a %s website receipt into another login', async (status) => {
    let seen = 0
    const { calls } = mediaRoutes(() => {
      host.switchAccount()
      return payload({ id: 'mc_old', billing: { kind: 'image' }, status: ++seen === 1 ? status : 'completed', data: [picture] })
    })
    const host = await mount()
    await expect(tool(host, 'media_get').execute({ id: 'mc_old' })).rejects.toMatchObject({ code: 'ABORTED' })
    expect(calls.map(r => [r.method, r.headers.get('x-dsh-auth-token')])).toEqual([['GET', 'long-lived-device-session']])
  }, 12_000)

  it.each(['failed', 'running', 'succeeded', 'same'])('binds legacy video status and refund to the initiating login (%s)', async (status) => {
    const { fetcher } = mediaRoutes(completed)
    const handler = fetcher.getMockImplementation()!
    const refunds: string[] = []
    let downloads = 0
    fetcher.mockImplementation(async (input, init) => {
      const req = new Request(input, init)
      const path = new URL(req.url).pathname
      if (path === '/video/api/v1/tasks/legacy') {
        if (status !== 'same') host.switchAccount()
        return Response.json({ status: status === 'same' ? 'failed' : status, output: { video_url: 'https://cdn.test/private.mp4' } })
      }
      if (path === '/auth-api/v0/dsh/media/refund') {
        refunds.push(req.headers.get('x-dsh-auth-token')!)
        return payload({})
      }
      if (req.url.startsWith('https://cdn.test/')) downloads++
      return handler(input, init)
    })
    const host = await mount()
    const run = tool(host, 'video_get').execute({ id: 'legacy' })
    if (status === 'same') await expect(run).resolves.toContain('failed')
    else await expect(run).rejects.toMatchObject({ code: 'ABORTED' })
    expect(refunds).toEqual(status === 'same' ? ['long-lived-device-session'] : [])
    expect(downloads).toBe(0)
  })

  it('does not read the account or exchange a key while registering media tools', async () => {
    const { calls } = mediaRoutes(completed)
    const host = await mount()
    expect(host.readLogin).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })

  it('recovers the same bytes with a new grant for the same user without a second submission or overwrite', async () => {
    const { readdir, stat } = await import('node:fs/promises')
    const { brandString } = await import('@deepseek-ai/dsh-brand')
    const { calls } = mediaRoutes(completed)
    const host = await mount()
    const userId = brandString<NonNullable<PlatformSession['userId']>>('synthetic-owner')
    const originalSession = await host.ctx.deepseekAccount.getPlatformSession()
    if (!originalSession) throw new Error('Test login unavailable')
    const grant = { ...originalSession, userId }
    host.readLogin.mockResolvedValue(grant)
    const args = { prompt: 'sample', output_path: 'original.png' }
    const original = savedReceipt(await tool(host, 'image_generate').execute(args, { callId: 'original' }))
    const path = original.data[0]!.path
    const before = await stat(path)
    host.readLogin.mockResolvedValue({ ...grant, token: 'other-device-session' })
    const get = tool(host, 'media_get')
    const lookup = { id: original.id, output_path: args.output_path }
    expect(savedReceipt(await get.execute(lookup))).toEqual(original)
    expect(savedReceipt(await get.execute(lookup))).toEqual(original)
    const after = await stat(path)
    expect([after.ino, after.mode, after.mtimeMs]).toEqual([before.ino, before.mode, before.mtimeMs])
    expect(await readFile(path, 'utf8')).toBe('picture')
    expect(submitted(calls).map(gatewayId)).toEqual([original.id])
    expect(calls.filter(r => r.url === gatewayURL + '/' + original.id)).toHaveLength(2)
    expect(downloaded(calls)).toHaveLength(2)
    const folder = join(host.root, '.dsh/qingclaw/media-output')
    const names = await readdir(folder)
    expect(names).toHaveLength(4)
    for (const name of names) {
      expect(name).toMatch(/^[a-f0-9]{64}[.]json$/u)
      expect(await readFile(join(folder, name), 'utf8')).not.toMatch(/synthetic-owner|device-session|platform[.]test/u)
    }
  })

  it('ignores a valid pre-isolation index and leaves the unscoped workspace file untouched', async () => {
    const { mkdir } = await import('node:fs/promises')
    const { calls } = mediaRoutes(completed)
    const host = await mount()
    const directory = join(host.root, '.dsh/qingclaw/media-output')
    await mkdir(directory, { recursive: true })
    const plan = { directory: '.', file: 'old.png' }
    const path = join(host.root, plan.file)
    await writeFile(path, 'legacy')
    const files = host.ctx.get('fs')!
    const version = (await files.stat(await files.resolve(path)))!.version
    const item = { path: plan.file, type: 'image/png', version }
    const oldIndex = (key: string) => join(directory, createHash('sha256')
      .update(JSON.stringify(['same-session', id, key])).digest('hex') + '.json')
    await writeFile(oldIndex('destination'), JSON.stringify(plan))
    await writeFile(oldIndex(JSON.stringify([plan, 0])), JSON.stringify(item))
    const result = savedReceipt(await tool(host, 'media_get').execute({ id }))
    expect(result.data[0]?.path).not.toBe(path)
    expect(await readFile(result.data[0]!.path, 'utf8')).toBe('picture')
    expect(await readFile(path, 'utf8')).toBe('legacy')
    expect(downloaded(calls)).toHaveLength(1)
    expect(submitted(calls)).toHaveLength(0)
  })

  it.each(['logout', 'unavailable', 'same-token'])('stops on %s and offers receipt recovery without disclosing the path or id', async (mode) => {
    const { calls } = mediaRoutes(completed, () => {
      if (mode === 'logout') host.readLogin.mockResolvedValue(null)
      if (mode === 'unavailable') host.readLogin.mockRejectedValue(new Error('private storage'))
      if (mode === 'same-token') host.ctx.emit('deepseek-account/signed-out')
      return bytes('original')
    })
    const host = await mount()
    const run = tool(host, 'image_generate').execute({ prompt: 'private', output_path: 'private.png' }, { callId: 'once' })
    await expect(run).rejects.toMatchObject({ code: 'ABORTED' })
    await expect(run).rejects.toThrow(/media_get.*原编号.*请勿重复生成/u)
    await expect(run).rejects.not.toThrow(/private|gm_|device-session/u)
    await expect(readFile(join(host.root, 'private.png'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(submitted(calls).map(gatewayId)).toEqual([imageId('once', 0)])
  })
})

describe('legacy video task recovery', () => {
  async function legacy(id: string, task_status: string, task_id = id, offline = false, extra?: Record<string, unknown> | string) {
    const { fetcher } = mediaRoutes(() => { throw new Error('unexpected API') })
    const normal = fetcher.getMockImplementation()!
    const evidence = { polls: 0, downloads: 0, refunds: [] as string[] }
    fetcher.mockImplementation(async (input, init) => {
      const req = new Request(input, init)
      const path = new URL(req.url).pathname
      if (path === '/video/api/v1/tasks/' + id) {
        evidence.polls++
        if (typeof extra === 'string') return new Response(extra)
        return Response.json({
          request_id: 'unused-request-id', output: { task_id, task_status, video_url: 'https://cdn.test/offline.mp4' }, ...extra,
        })
      }
      if (path === '/auth-api/v0/dsh/media/refund') {
        const body = await req.json() as { provider_task_id: string }
        evidence.refunds.push(body.provider_task_id)
        return payload({ status: 'refunded' })
      }
      if (path === '/offline.mp4') {
        evidence.downloads++
        if (offline) return new Response(null, { status: 503 })
      }
      return normal(input, init)
    })
    const host = await mount()
    const get = host.registered.find(item => item.name === 'video_get')!
    return { get, evidence }
  }

  it.each(['.', '..', 'a/b', 'a'.repeat(201)])('rejects invalid legacy IDs before polling (case %#)', async (id) => {
    const { get, evidence } = await legacy(id, 'SUCCEEDED')
    await expect(get.execute({ id })).rejects.toThrow('编号')
    expect(evidence).toEqual({ polls: 0, downloads: 0, refunds: [] })
  })
  it.each(['legacy', 'legacy.42', 'a'.repeat(200)])('saves a matching archived task (case %#)', async (id) => {
    const { get, evidence } = await legacy(id, 'SUCCEEDED')
    const result = savedReceipt(await get.execute({ id }))
    expect(result.id).toBe(id)
    expect(await readFile(result.data[0]!.path, 'utf8')).toBe('movie')
    expect(evidence).toEqual({ polls: 1, downloads: 1, refunds: [] })
  })
  it.each(['FAILED', 'CANCELED'])('requests a single refund for %s', async (status) => {
    const { get, evidence } = await legacy('legacy', status)
    await expect(get.execute({ id: 'legacy' })).resolves.toContain(status)
    expect(evidence).toEqual({ polls: 1, downloads: 0, refunds: ['legacy'] })
  })
  it.each(['SUCCEEDED', 'FAILED', 'RUNNING'])('rejects another task before acting on %s', async (status) => {
    const { get, evidence } = await legacy('legacy', status, 'other')
    await expect(get.execute({ id: 'legacy' })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(evidence).toEqual({ polls: 1, downloads: 0, refunds: [] })
  })
  it.each([{ extra: 'invalid' }, { extra: { status: 'failed' } }, { extra: { task_id: 'other' } }])(
    'rejects invalid and conflicting status data (case %#)', async ({ extra }) => {
      const { get, evidence } = await legacy('legacy', 'SUCCEEDED', 'legacy', false, extra)
      await expect(get.execute({ id: 'legacy' })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
      expect(evidence).toEqual({ polls: 1, downloads: 0, refunds: [] })
    })
  it('directs a failed archive download to the tool that can resume it', async () => {
    const { get } = await legacy('legacy', 'SUCCEEDED', 'legacy', true)
    await expect(get.execute({ id: 'legacy' })).rejects.toThrow('video_get')
  })
})

async function ownerCatalog(catalog: () => Response, selected = 'image-first') {
  const { ModelTokenCache } = await import('../src/model-token.ts')
  const { websiteMedia } = await import('../src/website-media.ts')
  type Route = { path: string; fetch: (request: Request) => Promise<Response> }
  const ctx = new Context()
  contexts.push(ctx)
  const { calls, fetcher } = mediaRoutes(() => { throw new Error('unexpected submission') }, undefined, catalog)
  const mutate = vi.fn(async (_namespace: string, _changes: unknown[]) => {})
  const routes = new Map<string, Route>()
  ctx.provide('settings', { mutate })
  ctx.provide('connection', { fetch: { register(route: Route) {
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  } } })
  let session: PlatformSession | null = { origin: 'https://platform.test', token: 'long-lived-device-session', userId: null }
  const tokens = new ModelTokenCache({ account: { getPlatformSession: async () => session }, timeoutMs: () => 3_000 })
  ctx.effect(() => () => tokens.dispose(), 'dispose catalog test cache')
  const media = websiteMedia(ctx, tokens, 'account', () => selected)
  const path = '/api/qingclaw-media/models'
  await vi.waitFor(() => { expect(routes.has(path)).toBe(true) })
  const fetchRoute = (init?: RequestInit, kind = 'image') =>
    routes.get(path)!.fetch(new Request('http://localhost' + path + '?kind=' + kind, init))
  const switchGrant = (logout = false) => {
    session = logout ? null : { origin: 'https://platform.test', token: 'other-device-session', userId: null }
  }
  const exchanges = () => calls.filter(r => r.url.endsWith('/model_token')).map(r => r.headers.get('x-dsh-auth-token'))
  return { fetcher, mutate, media, fetchRoute, switchGrant, exchanges, route: routes.get(path)! }
}

function choose(id: unknown): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) }
}

describe('media handoff during the owner catalog request', () => {
  it.each(['GET', 'POST'])('discards the original login’s delayed %s catalog before returning rows or saving', async (method) => {
    const ready = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    const host = await ownerCatalog(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) { ready.resolve(controller) },
    })))
    const response = host.fetchRoute(method === 'GET' ? undefined : choose('former-private-model'))
    const body = await ready.promise
    host.switchGrant()
    body.enqueue(new TextEncoder().encode(JSON.stringify({ data: [{ id: 'former-private-model', kind: 'image' }] })))
    body.close()
    const result = await response
    expect.soft(result.ok).toBe(false)
    expect.soft(await result.text()).not.toContain('former-private-model')
    expect(host.mutate).not.toHaveBeenCalled()
  })
})

describe('media handoff while local settings are being persisted', () => {
  it('does not disclose the previous catalog when the grant changes during the write', async () => {
    const host = await ownerCatalog(() => Response.json({ data: [{ id: 'former-private-model', kind: 'image' }] }))
    host.mutate.mockImplementationOnce(async () => { host.switchGrant(true) })
    const response = await host.fetchRoute(choose('former-private-model'))
    expect(host.mutate).toHaveBeenCalledTimes(1)
    expect(response.ok).toBe(false)
    expect(await response.text()).not.toContain('former-private-model')
  })
})

describe('media handoff after reauthentication or caller cancellation', () => {
  it('refreshes a refused catalog token on the next read and reuses the replacement', async () => {
    const data = [{ id: 'listed', kind: 'image' }]
    const catalog = vi.fn(() => Response.json({ data })).mockReturnValueOnce(new Response(null, { status: 401 }))
    const host = await ownerCatalog(catalog)
    await expect(host.media.list('image')).rejects.toMatchObject({ code: 'ACCOUNT_SIGN_IN_REQUIRED', failure: { status: 401 } })
    expect(host.exchanges()).toEqual(['long-lived-device-session'])
    expect(await host.media.list('image')).toEqual(data)
    expect(host.exchanges()).toHaveLength(2)
    expect(await host.media.list('image')).toEqual(data)
    expect(host.exchanges()).toEqual(['long-lived-device-session', 'long-lived-device-session'])
  })

  it.each([
    { status: 401, action: 'switch' },
    { status: 403, action: 'switch' },
    { status: 401, action: 'cancel' },
    { status: 403, action: 'cancel' },
    { status: 200, action: 'cancel' },
    { status: 200, action: 'both' },
    { status: 401, action: 'both' },
    { status: 403, action: 'both' },
  ])('does not publish, persist or evict the current credential on a late $status after $action', async ({ status, action }) => {
    const host = await ownerCatalog(() => Response.json({ data: [{ id: 'listed', kind: 'image' }] }))
    await host.media.list('image')
    const started = Promise.withResolvers<undefined>()
    const late = Promise.withResolvers<Response>()
    // Emulate a transport that does not honor the abort signal and a site that reissues the same JWT.
    host.fetcher.mockImplementationOnce(async () => {
      started.resolve(undefined)
      return late.promise
    })
    const controller = new AbortController()
    const pending = host.fetchRoute({ ...choose('former-private-model'), signal: controller.signal })
    await started.promise
    if (action !== 'cancel') {
      host.switchGrant()
      await host.media.list('image')
    }
    if (action !== 'switch') controller.abort()
    late.resolve(Response.json({ data: [{ id: 'former-private-model', kind: 'image' }] }, { status }))
    const result = await pending
    expect.soft(result.ok).toBe(false)
    expect.soft(await result.text()).not.toContain('former-private-model')
    expect.soft(host.mutate).not.toHaveBeenCalled()
    expect(await host.media.list('image')).toEqual([{ id: 'listed', kind: 'image' }])
    expect(host.exchanges()).toEqual(action === 'cancel'
      ? ['long-lived-device-session']
      : ['long-lived-device-session', 'other-device-session'])
  })
})

describe('media handoff while awaiting a local request body', () => {
  it.each(['cancel', 'switch'])('does not invoke settings on %s while parsing a POST', async (action) => {
    const host = await ownerCatalog(() => Response.json({ data: [{ id: 'former-private-model', kind: 'image' }] }))
    const controller = new AbortController()
    const request = new Request('http://localhost/api/qingclaw-media/models?kind=image', {
      ...choose('former-private-model'), signal: controller.signal,
    })
    const parse = request.json.bind(request)
    vi.spyOn(request, 'json').mockImplementation(async () => {
      const body: unknown = await parse()
      if (action === 'cancel') controller.abort()
      else host.switchGrant()
      return body
    })
    const result = await host.route.fetch(request)
    expect.soft(result.ok).toBe(false)
    expect.soft(await result.text()).not.toContain('former-private-model')
    expect(host.mutate).not.toHaveBeenCalled()
  })
})

describe('media catalog labels in settings', () => {
  it.each([{ label: { name: 'unexpected' } }, { label: 123 }, { label: null }, { label: '  ' }])(
    'keeps the selected ID and useful choices when a display field is malformed %j', async ({ label }) => {
      const first = { id: 'image-first', kind: 'image', default: true, display_name: 'First', provider: 'Studio' }
      const second = { id: 'image-second', kind: 'image', display_name: label, provider: label }
      const host = await ownerCatalog(() => Response.json({ data: [first, second] }), second.id)
      for (const init of [undefined, choose(second.id)]) {
        const response = await host.fetchRoute(init)
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
          selected: second.id, models: [first, { ...second, display_name: '', provider: '' }],
        })
      }
      expect(host.mutate).toHaveBeenCalledExactlyOnceWith('account', [{ op: 'set', path: ['imageModel'], value: second.id }])
    },
  )
})
