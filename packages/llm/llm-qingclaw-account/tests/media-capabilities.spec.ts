/** Exercise public gateway metadata against the desktop's actual argument parser. */
import { describe, expect, it } from 'vitest'
import { argumentFields, parseCapabilities, readMediaArgs, toolProperties, toolSummary } from '../src/media-capabilities.ts'
import { mediaInput } from '../src/media-input.ts'
import type { MediaKind } from '../src/media.ts'

const images = { type: 'array', minItems: 1, maxItems: 14, items: { type: 'string' } }
const seed = { type: 'integer', minimum: 0, maximum: 2_147_483_647 }
const flag = { type: 'boolean' }
const text = { type: 'string' }

function selected(kind: MediaKind, fields: object) {
  const catalog = parseCapabilities({ schema_version: 1, models: [{ model: 'selected', version: 'v1', kind, modes: ['sample'], fields }] })
  const model = catalog.models[0]!
  const controls = argumentFields(kind, model)
  return {
    schema: toolProperties(controls),
    run: (args: unknown) => mediaInput(kind, readMediaArgs(kind, controls, args), model),
  }
}

describe('public model fields', () => {
  it('keeps the price and strips private fields from the four cloud tool summaries', () => {
    const source = {
      fields: { count: { ...seed, endpoint: 'private' } }, modes: ['search'], rate: { per_call: 3, internal: 'private' }, endpoint: 'private',
    }
    expect(toolSummary({ search: source, undocumented: source })).toEqual({
      search: { fields: { count: seed }, modes: ['search'], rate: { per_call: 3 } },
    })
  })

  it.each(['model', 'prompt', 'input', 'kind', 'capability_version', 'output_path', 'endpoint', 'constructor', 'n'])(
    'never allows a remotely declared %s to control identity, output or billing', (key) => {
      expect(() => selected('image', { [key]: text })).toThrow('声明格式')
    },
  )
  it('drops prototype-shaped keys before generating a declaration', () => {
    const fields = Object.fromEntries([['__proto__', text]])
    const tool = selected('image', fields)
    expect(Object.hasOwn(tool.schema, '__proto__')).toBe(false)
    expect(() => tool.run({ prompt: 'clip', ...fields })).toThrow('__proto__')
  })
  it('rejects an unsupported schema revision', () => {
    expect(() => parseCapabilities({ schema_version: 2, models: [] })).toThrow('更新客户端')
  })
})

describe('image and voice selection', () => {
  it('keeps fourteen ordered images and false or zero controls', () => {
    const tool = selected('image', { images, seed, watermark: flag })
    const refs = Array.from({ length: 14 }, (_, i) => 'attachment:' + String(i + 1))
    expect(tool.run({ prompt: 'paint', images: refs, watermark: false, seed: 0 })).toMatchObject({
      parameters: { prompt: 'paint', capability_version: 'v1', watermark: false, seed: 0, n: 1 },
      slots: refs.map(url => ({ type: 'reference_image', url })),
    })
    expect(() => tool.run({ prompt: 'paint', images: [...refs, 'extra.png'] })).toThrow('images')
    expect(() => tool.run({ prompt: 'paint', seed: -1 })).toThrow('seed')
    expect(() => tool.run({ prompt: 'paint', model: 'bypass' })).toThrow('model')
  })

  it('keeps independent variations distinct from native groups and layers', () => {
    const tool = selected('image', { images, layers: flag, groupSize: { ...seed, minimum: 2, maximum: 6 } })
    expect(() => tool.run({ prompt: 'paint', groupSize: 4, n: 2 })).toThrow('只能选择一种')
    expect(() => tool.run({ prompt: 'paint', layers: true })).toThrow('提供一张图片')
    expect(() => tool.run({ prompt: 'paint', groupSize: 2, output_path: 'one.png' })).toThrow('output_dir')
    expect(tool.run({ prompt: 'paint', groupSize: 4 })).toMatchObject({ parameters: { groupSize: 4 }, count: 1 })
  })

  it('omits redundant Qwen thinking controls only when prompt expansion is disabled', () => {
    const tool = selected('image', { images, promptExtend: flag, enableThinking: flag })
    const request = { prompt: 'paint', images: ['reference.jpg'], promptExtend: false, enableThinking: false }
    const order = tool.run(request)
    expect(order.parameters).toMatchObject({ promptExtend: false })
    expect(order.parameters).not.toHaveProperty('enableThinking')
    expect(request.enableThinking).toBe(false)
    expect(() => tool.run({ ...request, enableThinking: true })).toThrow('promptExtend')
    expect(tool.run({ ...request, promptExtend: true }).parameters).toMatchObject({ promptExtend: true, enableThinking: false })
    expect(tool.run({ prompt: 'paint', enableThinking: true }).parameters.enableThinking).toBe(true)
  })

  it('detects conflicting layer and transparency controls before resolving references', () => {
    const tool = selected('image', { images, layers: flag, background: text, outputFormat: text })
    const request = { prompt: 'paint', images: ['reference.jpg'] }
    for (const background of ['transparent', 'opaque']) {
      expect(() => tool.run({ ...request, layers: true, background })).toThrow('background')
    }
    const transparent = { ...request, background: 'transparent' }
    expect(() => tool.run({ ...transparent, outputFormat: 'jpeg' })).toThrow('PNG')
    expect(tool.run(transparent).parameters).not.toHaveProperty('outputFormat')
    expect(tool.run({ ...transparent, outputFormat: 'png' }).parameters.outputFormat).toBe('png')
    expect(tool.run({ ...request, layers: false, background: 'opaque', outputFormat: 'jpeg' }).parameters.outputFormat).toBe('jpeg')
    expect(tool.run({ ...request, layers: true }).parameters.layers).toBe(true)
  })

  it('keeps model-specific speech controls and admits a future primitive without a new client mapping', () => {
    const tool = selected('audio', {
      voice: text, speechRate: { type: 'integer', minimum: -50, maximum: 100 },
      format: { type: 'string', enum: ['mp3', 'wav'] }, futureValue: flag,
    })
    const args = { voice: 'vv', speechRate: 0, format: 'wav', futureValue: false }
    expect(tool.run({ ...args, text: '你好', title: 'sample' }).parameters).toEqual({ input: '你好', capability_version: 'v1', ...args })
    expect(() => tool.run({ ...args, text: '你好', format: 'flac' })).toThrow('format')
    expect(() => tool.run({ ...args, text: '你好', speechRate: -51 })).toThrow('speechRate')
  })
})

describe('video operations', () => {
  const tool = selected('video', {
    size: text, ratio: text, sound: flag, firstFrame: text, lastFrame: text, seed,
    seconds: { ...text, enum: ['auto', 'smart', '5'] }, mode: { ...text, enum: ['edit', 'extend'] },
    images: { ...images, maxItems: 30 }, videos: images, files: images, webpages: images, promptExtend: flag,
  })
  it.each([['720x1280', '9:16'], ['720×720', '1:1'], ['1280x720', '16:9']])('retains the aspect of %s', (size, ratio) => {
    expect(tool.run({ prompt: 'clip', size, sound: false, seconds: 'auto' }).parameters).toEqual({
      prompt: 'clip', ratio, resolution: '720P', sound: false, seconds: 5, capability_version: 'v1',
    })
  })

  it('rejects conflicting ratios and invalid roles', () => {
    expect(() => tool.run({ prompt: 'clip', size: '720x1280', ratio: '16:9' })).toThrow('不一致')
    expect(() => tool.run({ prompt: 'clip', lastFrame: 'a.png' })).toThrow('firstFrame')
    expect(() => tool.run({ prompt: 'clip', mode: 'extend' })).toThrow('videos')
    expect(() => tool.run({ prompt: 'clip', files: ['https://cdn.test/1.pdf'], promptExtend: false })).toThrow('files')
  })

  it('preserves explicit smart duration and lets edit mode resolve an absent duration', () => {
    const videos = ['https://cdn.test/clip.mp4']
    const params = { prompt: 'clip', videos, mode: 'edit' }
    expect(tool.run(params).parameters.seconds).toBeUndefined()
    expect(tool.run({ ...params, seconds: 'smart' })).toMatchObject({
      parameters: { mode: 'edit', seconds: -1 }, slots: [{ type: 'reference_video', url: videos[0] }],
    })
    expect(tool.run({ prompt: 'clip', webpages: ['https://site.test/article'] }).slots)
      .toEqual([{ type: 'reference_webpage', url: 'https://site.test/article' }])
    expect(tool.run({ prompt: 'clip', files: ['https://site.test/1.pdf'] }).slots)
      .toEqual([{ type: 'reference_file', url: 'https://site.test/1.pdf' }])
  })
})
