/** Video tool arguments, media slots, and the request body the gateway receives. */
import { Buffer } from 'node:buffer'
import { readFile, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { CommandDefinition, CommandInvocation } from '@deepseek-ai/dsh-commands'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type { AccountRequestCredential, DeepSeekAccount, PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as QingClawAccount from '../src/index.ts'
import {
  dataUrlOf, imageMediaTypeOf, isHostedReference, MAX_IMAGE_BYTES, mediaKindOf, MediaArgumentError,
  readVideoArgs, resolutionOf, SMART_DURATION, VIDEO_RATIOS, videoSynthesisRequest,
} from '../src/media.ts'

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.restoreAllMocks()
})

/** One tool as the plugin registered it. */
interface RegisteredTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  execute(args: unknown, exec?: { signal?: AbortSignal }): Promise<unknown>
}

/** Filesystem stub standing in for the session provider. */
interface FakeFileSystem {
  resolve(path: string, options: { signal?: AbortSignal }): Promise<object>
  readBytes(target: object, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>
}

async function mount(options: { fs?: FakeFileSystem; imageModel?: string } = {}) {
  const registered: RegisteredTool[] = []
  const commands = new Map<string, CommandDefinition>()
  const routes = new Map<string, ConnectionFetchRoute>()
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
  ctx.provide('tools', {
    register: (definition: RegisteredTool) => {
      registered.push(definition)
      return () => {}
    },
  })
  ctx.provide('commands', { register: (command: CommandDefinition) => { commands.set(command.name, command) } })
  ctx.provide('connection', { fetch: { register: (route: ConnectionFetchRoute) => {
    routes.set(route.path, route)
    return async () => { routes.delete(route.path) }
  } } })
  if (options.fs !== undefined) ctx.provide('fs', options.fs)
  await ctx.plugin(QingClawAccount, {
    baseURL: 'https://gateway.test/v1',
    ...(options.imageModel === undefined ? {} : { imageModel: options.imageModel }),
  })
  const video = registered.find(tool => tool.name === 'video_generate')
  if (video === undefined) throw new Error('video_generate was not registered')
  return { ctx, video, registered, commands, routes }
}

const payload = (result: Record<string, unknown>) => Response.json({ code: 0, data: { biz_code: 0, biz_data: result } })
function mediaWebsite(generate: (request: Request) => Promise<Response> | Response) {
  const exp = Math.floor(Date.now() / 1000) + 900
  const token = 'header.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.sig'
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    expect(url.origin).toBe('https://platform.test')
    if (url.pathname.endsWith('/model_token')) return payload({ token, token_type: 'Bearer', expires_in: 900, expires_at: exp })
    if (url.pathname.endsWith('/models')) {
      expect(request.headers.get('x-dsh-auth-token')).toBe('Bearer ' + token)
      const kind = url.searchParams.get('kind')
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

describe('explicit composer generation', () => {
  const invocation = (text: string) => ({
    rawInput: text, commandId: 'cmd-123', signal: new AbortController().signal, agent: { session: { id: 'session-123' } },
  }) as unknown as CommandInvocation

  it('sends each selected mode to the matching website model without a language-model turn', async () => {
    const calls: Record<string, unknown>[] = []
    mediaWebsite(async (req) => {
      const body = await req.json() as Record<string, unknown>
      calls.push(body)
      return payload({ model: body.model, id: 'mc_example', status: body.kind === 'video' ? 'queued' : 'completed' })
    })
    const { commands, registered } = await mount({ imageModel: 'image-second' })
    const outcomes = []
    for (const name of ['image', 'video', 'speech']) {
      outcomes.push(await commands.get(name)!.handler(invocation(' 云朵')))
    }
    expect(calls).toMatchObject([
      { kind: 'image', model: 'image-second', prompt: '云朵', n: 1 },
      { kind: 'video', model: 'video-first', prompt: '云朵', seconds: 5, resolution: '720P' },
      { kind: 'audio', model: 'audio-first', input: '云朵' },
    ])
    expect(calls[1]).not.toHaveProperty('sound')
    expect(outcomes.every(item => item.kind === 'success')).toBe(true)
    expect(JSON.parse(outcomes[1]!.text!)).toMatchObject({ id: 'mc_example', status: 'queued' })
    for (const [name, property] of [['image_generate', 'prompt'], ['video_get', 'id'], ['audio_generate', 'text']]) {
      expect(registered.find(tool => tool.name === name)?.parameters).toMatchObject({
        type: 'object', required: [property], properties: { [property!]: { type: 'string' } },
      })
    }
    const empty = await commands.get('image')!.handler(invocation('  '))
    expect(empty.kind).toBe('error')
    expect(calls).toHaveLength(3)
  })

  it('resumes the queued website task via the owner route without posting a new generation', async () => {
    const upstream = mediaWebsite((req) => {
      expect(req.method).toBe('GET')
      expect(new URL(req.url).pathname).toBe('/auth-api/v0/dsh/media/generations/mc_example')
      return payload({ id: 'mc_example', status: 'completed', data: [{ url: 'https://cdn.example/film.mp4' }] })
    })
    const { routes } = await mount()
    const result = routes.get('/api/qingclaw-media/result')!
    const read = (id: string) => result.fetch(new Request('http://localhost/api/qingclaw-media/result?id=' + encodeURIComponent(id)))
    expect((await read('../external')).status).toBe(400)
    expect(upstream).not.toHaveBeenCalled()
    const response = await read('mc_example')
    expect(await response.json()).toMatchObject({ status: 'completed', data: [{ url: 'https://cdn.example/film.mp4' }] })
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(upstream).toHaveBeenCalledTimes(1)
  })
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
    const bodies: Record<string, unknown>[] = []
    mediaWebsite(async (request) => {
      if (request.method === 'GET') {
        expect(new URL(request.url).pathname).toMatch(/mc_video$/u)
        return payload({ id: 'mc_video', status: 'completed', data: [{ url: 'https://cdn.test/video.mp4' }] })
      }
      bodies.push(await request.json())
      return payload({ id: 'mc_video', status: 'queued' })
    })
    const { video, registered } = await mount()
    const answer = JSON.parse(String(await video.execute({ prompt: 'whale', seconds: 'auto', sound: false })))
    expect(bodies).toEqual([{ request_id: expect.any(String), kind: 'video', model: 'video-first', prompt: 'whale',
      seconds: 5, resolution: '720P', sound: false, media: [] }])
    expect(answer.id).toBe('mc_video')
    const finish = await registered.find(item => item.name === 'video_get')!.execute({ id: answer.id })
    expect(JSON.parse(String(finish)).data[0].url).toBe('https://cdn.test/video.mp4')
  })
  it('sends the configured image model and refuses a delisted preference', async () => {
    mediaWebsite(async (request) => {
      expect(await request.json()).toMatchObject({ kind: 'image', model: 'image-second', n: 1 })
      return payload({ id: 'mc_image', status: 'completed', data: [{ url: 'https://cdn.test/image.png' }] })
    })
    const first = await mount({ imageModel: 'image-second' })
    const tool = first.registered.find(item => item.name === 'image_generate')!
    expect(await tool.execute({ prompt:'wave',n:2 })).toContain('image.png')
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
    const result = JSON.parse(String(await tool.execute({ text:'hello' })))
    expect(await readFile(result.data[0].path,'utf8')).toBe('mp3')
    expect(result.data[0].audio_base64).toBeUndefined()
    await rm(dirname(result.data[0].path), { recursive:true })
    website.mockRestore()
    mediaWebsite(() => payload({ id:'mc_failed', status:'failed',error:'音色不可用' }))
    await expect(tool.execute({ text:'hello' })).rejects.toThrow('音色不可用')
  })

  it('reads a local first frame and sends it as a first_frame data URL', async () => {
    const bytes = new Uint8Array([9, 8, 7])
    const reads: number[] = []
    const fs: FakeFileSystem = {
      resolve: async (path: string) => {
        expect(path).toBe('/tmp/character.jpg')
        return {}
      },
      readBytes: async (_target, _signal, maxBytes) => {
        reads.push(maxBytes)
        return bytes
      },
    }
    const bodies: Record<string, unknown>[] = []
    mediaWebsite(async (request) => {
      bodies.push(await request.json())
      return payload({ id:'mc_test',status:'queued' })
    })
    const { video } = await mount({ fs })
    await video.execute({ prompt: 'the character runs', firstFrame: '/tmp/character.jpg' })
    expect(reads).toEqual([MAX_IMAGE_BYTES])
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
