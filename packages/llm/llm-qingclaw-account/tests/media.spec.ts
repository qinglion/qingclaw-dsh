/** Video tool arguments, media slots, and the request body the gateway receives. */
import { Buffer } from 'node:buffer'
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
  execute(args: unknown, exec?: { signal?: AbortSignal; agent?: { session: { id: string } } }): Promise<unknown>
}

/** Fields exposed to the model after a successful local save. */
interface SavedFile {
  path: string
  workspace_path: string
  markdown: string
  audio_base64?: string
}

function savedReceipt(value: unknown) {
  return JSON.parse(String(value)) as { data: SavedFile[] }
}

async function mount(options: { root?: string; readOnly?: boolean; imageModel?: string } = {}) {
  const root = options.root ?? await mkdtemp(join(tmpdir(), 'qingclaw-media-test-'))
  if (!options.root) workspaces.push(root)
  const registered: RegisteredTool[] = []
  const definitions = new Map<string, ToolDefinition>()
  const session: PlatformSession = {
    origin: 'https://platform.test',
    token: 'long-lived-device-session',
    userId: null,
    requestHeaders: {},
  }
  const account: Pick<DeepSeekAccount, 'getPlatformSession' | 'refreshUsage'> & {
    resolveRequestCredential: (url: string) => Promise<AccountRequestCredential>
  } = {
    getPlatformSession: async (): Promise<PlatformSession> => session,
    refreshUsage: async (): Promise<void> => {},
    resolveRequestCredential: async () => ({
      headers: {}, revoked: new AbortController().signal, reject: async (): Promise<void> => {},
    }),
  }
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  ctx.provide('deepseekAccount', account as DeepSeekAccount)
  const allowedByAgent = new WeakMap<object, Set<string>>()
  // A sibling plugin owns tools in Desktop. Providing it at the root would grant every plugin access.
  await ctx.plugin((provider) => {
    provider.provide('tools', {
      registered: (name: string, scope: object) => allowedByAgent.get(scope)?.has(name) ? definitions.get(name) : undefined,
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
  })
  const video = registered.find(tool => tool.name === 'video_generate')
  if (video === undefined) throw new Error('video_generate was not registered')
  return { ctx, video, registered, definitions, allowedByAgent, root }
}

const payload = (result: Record<string, unknown>) => Response.json({ code: 0, data: { biz_code: 0, biz_data: result } })
function mediaWebsite(
  generate: (request: Request) => Promise<Response> | Response,
  asset?: (request: Request) => Response | Promise<Response>,
) {
  const exp = Math.floor(Date.now() / 3_600_000) * 3600 + 7200
  const token = 'header.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.sig'
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.origin === 'https://cdn.test') {
      expect(request.headers.has('authorization') || request.headers.has('x-dsh-auth-token')).toBe(false)
      if (asset) return asset(request)
      return new Response(url.pathname.endsWith('.mp4') ? 'movie' : 'picture',
        { headers: { 'content-type': url.pathname.endsWith('.mp4') ? 'video/mp4' : 'image/png' } })
    }
    expect(url.origin).toBe('https://platform.test')
    if (url.pathname.endsWith('/model_token')) return payload({ token, token_type: 'Bearer', expires_in: 900, expires_at: exp })
    if (url.pathname.endsWith('/models')) {
      expect(request.headers.get('x-dsh-auth-token')).toBe('Bearer ' + token)
      const kind = url.searchParams.get('kind')
      if (!kind) throw new Error('A media model query must specify its kind')
      return Response.json({ data: [
        { id: kind + '-first', kind, default: true, resolutions: ['720P','1080P'] },
        { id: kind + '-second', kind },
      ] })
    }
    expect(url.pathname).toContain('/auth-api/v0/dsh/media/generations')
    expect(request.headers.get('x-dsh-auth-token')).toBe('long-lived-device-session')
    return generate(request)
  })
}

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

describe('video_generate tool', () => {
  it('sends the selected generation to the website and polls its returned id', async () => {
    let reads = 0
    const bodies: Record<string, unknown>[] = []
    mediaWebsite(async (request) => {
      if (request.method === 'GET') {
        expect(new URL(request.url).pathname).toMatch(/mc_video$/u)
        if (++reads === 1) return payload({ id: 'mc_video', status: 'in_progress' })
        return payload({ id: 'mc_video', status: 'completed', data: [{ url: 'https://cdn.test/video.mp4' }] })
      }
      bodies.push(await request.json() as Record<string, unknown>)
      return payload({ id: 'mc_video', status: 'queued' })
    })
    const { video, registered } = await mount()
    const answer = JSON.parse(String(await video.execute({ prompt: 'whale', title: '海上鲸鱼', seconds: 'auto', sound: false }))) as { id: string }
    expect(bodies).toHaveLength(1)
    const { request_id: requestId, ...options } = bodies[0]!
    expect(requestId).toBeTypeOf('string')
    expect(options).toEqual({ kind: 'video', model: 'video-first', prompt: 'whale',
      seconds: 5, resolution: '720P', sound: false, media: [] })
    expect(answer.id).toBe('mc_video')
    const finish = await registered.find(item => item.name === 'video_get')!.execute({ id: answer.id })
    const file = savedReceipt(finish).data[0]!
    expect(file.workspace_path).toBe('生成素材/视频/海上鲸鱼-mc_video.mp4')
    expect(await readFile(file.path, 'utf8')).toBe('movie')
    expect(String(finish)).not.toContain('https://')
    expect(reads).toBe(2)
    expect(bodies).toHaveLength(1)
  }, 15_000)
  it('sends the configured image model and refuses a delisted preference', async () => {
    mediaWebsite(async (request) => {
      expect(await request.json()).toMatchObject({ kind: 'image', model: 'image-second', n: 1 })
      return payload({ id: 'mc_image', status: 'completed', data: [{ url: 'https://cdn.test/image.png' }] })
    })
    const first = await mount({ imageModel: 'image-second' })
    const tool = first.registered.find(item => item.name === 'image_generate')!
    expect(await tool.execute({ prompt:'wave',n:2 })).toContain('wave-mc_image.png')
    const second = await mount({ imageModel:'retired' })
    await expect(second.registered.find(item => item.name === 'image_generate')!.execute({ prompt:'wave' })).rejects.toThrow('已下架')
  })
  it('materializes binary speech and returns an actionable provider error', async () => {
    const website = mediaWebsite(async (request) => {
      expect(await request.json()).toMatchObject({ kind: 'audio', model: 'audio-first', input: 'hello' })
      return payload({ id:'mc_audio', status:'completed', data:[{ content_type:'audio/mpeg',audio_base64:'bXAz' }] })
    })
    const { registered } = await mount()
    const tool = registered.find(item => item.name === 'audio_generate')!
    const result = savedReceipt(await tool.execute({ text:'hello' }))
    expect(await readFile(result.data[0]!.path,'utf8')).toBe('mp3')
    expect(result.data[0]!.audio_base64).toBeUndefined()
    website.mockRestore()
    mediaWebsite(() => payload({ id:'mc_failed', status:'failed',error:'音色不可用' }))
    await expect(tool.execute({ text:'hello' })).rejects.toThrow('音色不可用')
  })

  it('reads a local first frame and sends it as a first_frame data URL', async () => {
    const bytes = new Uint8Array([9, 8, 7])
    const bodies: Record<string, unknown>[] = []
    mediaWebsite(async (request) => {
      bodies.push(await request.json() as Record<string, unknown>)
      return payload({ id:'mc_test',status:'queued' })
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

  it("surfaces the website's insufficient-credit message without calling the gateway", async () => {
    mediaWebsite(() => Response.json({ code: 1, data: {
      biz_code: 1, biz_msg: 'insufficient_credits', biz_data: { message: '额度不足，无法生成。请购买更多额度。' },
    } }, { status: 402 }))
    const { video } = await mount()
    await expect(video.execute({ prompt: 'a whale', seconds: 5 }))
      .rejects.toThrow('额度不足，无法生成')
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
  it('reopens a pending task in a new plugin instance, saves every output to the original destination, and reuses it offline', async () => {
    let posted = 0
    let downloads = 0
    const fetcher = mediaWebsite((req) => {
      if (req.method === 'POST') {
        posted++
        return payload({ id: 'mc_saved', status: 'queued' })
      }
      return payload({ id: 'mc_saved', status: 'completed', billing: { kind: 'video', amount: 60 },
        data: [{ url: 'https://cdn.test/1.mp4?secret=example' }, { url: 'https://cdn.test/2.mp4' }] })
    }, (req) => {
      downloads++
      return new Response(new URL(req.url).pathname, { headers: { 'content-type': 'video/mp4' } })
    })
    const first = await mount()
    await first.video.execute({ prompt: 'river', output_path: '客户 素材/河边#01 50%.mp4' })
    const second = await mount({ root: first.root })
    const get = second.registered.find(tool => tool.name === 'media_get')!
    const receipt = savedReceipt(await get.execute({ id: 'mc_saved' }))
    expect(receipt.data.map(f => f.workspace_path)).toEqual(['客户 素材/河边#01 50%.mp4', '客户 素材/河边#01 50%-2.mp4'])
    expect(receipt.data[0]!.markdown).toBe('[视频](<./客户 素材/河边%2301 50%25.mp4>)')
    expect(await readFile(receipt.data[1]!.path, 'utf8')).toBe('/2.mp4')
    expect(JSON.stringify(receipt)).not.toContain('cdn.test')
    expect(savedReceipt(await get.execute({ id: 'mc_saved' }))).toEqual(receipt)
    expect(posted).toBe(1)
    expect(downloads).toBe(2)
    fetcher.mockRestore()
  })

  it('reports a failed download with the existing ID, retries without another charge, and keeps a colliding user file', async () => {
    let posted = 0
    let getAsset = 0
    mediaWebsite((req) => {
      if (req.method === 'POST') posted++
      return payload({ id: 'mc_retry', status: 'completed', billing: { kind: 'image' }, data: [{ url: 'https://cdn.test/image.png' }] })
    }, () => ++getAsset === 1 ? new Response('error', { status: 400 }) : new Response('image', { headers: { 'content-type': 'image/png' } }))
    const bundle = await mount()
    const tool = bundle.registered.find(x => x.name === 'image_generate')!
    await writeFile(join(bundle.root, '个人.png'), 'user')
    await expect(tool.execute({ prompt: 'sun', output_path: '个人.png' })).rejects.toThrow(/mc_retry.*HTTP 400.*media_get/)
    const get = bundle.registered.find(x => x.name === 'media_get')!
    const receipt = savedReceipt(await get.execute({ id: 'mc_retry' }))
    expect(receipt.data[0]!.workspace_path).toMatch(/^个人-[a-f0-9]+\.png$/u)
    expect(await readFile(receipt.data[0]!.path, 'utf8')).toBe('image')
    expect(await readFile(join(bundle.root, '个人.png'), 'utf8')).toBe('user')
    expect(posted).toBe(1)
  })

  it.each(['https://127.0.0.1/private', 'https://[::1]/private', 'https://host.internal/private',
    'https://localhost./private', 'http://cdn.test/private'])('blocks an unsafe download redirect to %s', async (location) => {
    const asset = vi.fn(() => new Response(null, { status: 302, headers: { location } }))
    mediaWebsite(() => payload({ id: 'mc_redirect', status: 'completed', data: [{ url: 'https://cdn.test/asset' }] }), asset)
    const { registered } = await mount()
    await expect(registered.find(x => x.name === 'image_generate')!.execute({ prompt: 'sky' }))
      .rejects.toThrow(/mc_redirect.*HTTPS.*media_get/u)
    expect(asset).toHaveBeenCalledTimes(1)
  })

  it.each([
    { 'content-type': 'text/html' },
    { 'content-type': 'image/png', 'content-length': '900' },
  ])('does not publish an error page or truncated file', async (headers) => {
    mediaWebsite(() => payload({ id: 'mc_invalid', status: 'completed', data: [{ url: 'https://cdn.test/asset' }] }),
      () => new Response('bad', { headers }))
    const { registered, root } = await mount()
    await expect(registered.find(x => x.name === 'image_generate')!.execute({ prompt: 'rose' }))
      .rejects.toThrow(/mc_invalid.*media_get/u)
    await expect(readFile(join(root, '生成素材', '图片', 'rose-mc_invalid.png'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects read-only, parent traversal, internal runtime directories and escaping symlinks before any billable POST', async () => {
    const send = vi.fn(() => payload({}))
    mediaWebsite(send)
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
