/** Resolve one approved tool request to a normalized order, preserving all explicit controls. */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import {
  dataUrlOf, DEFAULT_VIDEO_SECONDS, imageMediaTypeOf, isHostedReference, MAX_IMAGE_BYTES, mediaKindOf,
  MediaArgumentError, readVideoArgs, SMART_DURATION, videoRatio,
} from './media.ts'
import type { MediaItem, MediaKind } from './media.ts'
import { controls, type MediaArgs, type MediaCapability } from './media-capabilities.ts'
import type { MediaBinding } from './media-discovery.ts'
import type { MediaWorkspace } from './media-save.ts'

function localType(item: MediaItem) {
  const { type, url } = item
  const extra = type === 'reference_file' || type === 'reference_webpage'
  const isImage = !extra && mediaKindOf(type) === 'image'
  if (isImage && /^attachment:[1-9][0-9]{0,3}$/u.test(url)) return
  if (isHostedReference(url)) {
    if (/^data:/iu.test(url)) {
      if (!isImage || !/^data:image\/(?:png|jpeg|webp|bmp);base64,[A-Za-z0-9+/]+={0,2}$/u.test(url)) {
        throw new MediaArgumentError('仅图片参考素材支持 data URL，请使用 JPEG、PNG、WebP 或 BMP 图片。')
      }
      if (url.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 64) throw new MediaArgumentError('参考素材过大。')
    } else {
      const target = URL.parse(url)
      if (!target?.hostname || target.username || target.password ||
        (target.protocol !== 'https:' && (target.protocol !== 'oss:' || type === 'reference_webpage'))) {
        throw new MediaArgumentError('参考素材请使用有效的 HTTPS 或 oss:// 地址。')
      }
    }
    return
  }
  if (!isImage) throw new MediaArgumentError(type + ' must be an https or oss:// URL, only images are read from local files')
  const mime = imageMediaTypeOf(url)
  if (!mime) throw new MediaArgumentError('image must be an https URL, an oss:// URL, a data URL, or a local .jpg/.png/.webp/.bmp file')
  if (/(?:^|[\\/])(?:\.\.|\.dsh)(?:[\\/]|$)/iu.test(url)) throw new MediaArgumentError('请使用会话工作区内的图片。')
  return mime
}

interface MediaInput {
  readonly parameters: Record<string, unknown>
  readonly slots: MediaItem[]
  readonly count: number
}

/**
 * Parse all explicit controls before opening files or issuing a paid request.
 * @param kind - originating tool.
 * @param args - validated fields.
 * @param model - account declaration, if available.
 * @returns A normalized request with references still local.
 */
export function mediaInput(kind: MediaKind, args: MediaArgs, model?: MediaCapability): MediaInput {
  const extras = controls(args, model)
  const slots: MediaItem[] = []
  const count = args.n ?? 1
  let parameters: Record<string, unknown>
  switch (kind) {
    case 'image': {
      if (count < 1 || count > 4) throw new MediaArgumentError('n must be 1 to 4')
      const grouped = args.groupSize !== undefined || args.layers === true
      if (grouped && (count > 1 || (args.groupSize && args.layers))) {
        throw new MediaArgumentError('原生组图、图层拆分与独立多张出图只能选择一种。')
      }
      if ((count > 1 || grouped) && args.output_path !== undefined) throw new MediaArgumentError('生成多张图片时请使用 output_dir。')
      if (args.layers === true && args.images?.length !== 1) throw new MediaArgumentError('拆分图层时请在 images 中提供一张图片。')
      if (args.layers === true && args.background !== undefined) {
        throw new MediaArgumentError('拆分图层时无法指定背景，请移除 background 或关闭 layers。')
      }
      if (args.background === 'transparent' && args.outputFormat !== undefined && args.outputFormat !== 'png') {
        throw new MediaArgumentError('透明背景需要 PNG 图片，请将 outputFormat 设为 png 或省略该参数。')
      }
      if (args.promptExtend === false) {
        if (args.enableThinking === true) {
          throw new MediaArgumentError('开启 enableThinking 需要允许改写提示词，请将 promptExtend 设为 true 或关闭思考。')
        }
        // Qwen disables thinking along with prompt expansion and rejects even an explicit false.
        delete extras.enableThinking
      }
      for (const url of args.images ?? []) slots.push({ type: 'reference_image', url: url.trim() })
      parameters = { ...extras, prompt: args.prompt, size: args.size, n: 1 }
      break
    }
    case 'audio':
      parameters = { ...extras, input: args.text, voice: args.voice }
      break
    case 'video': {
      const call = readVideoArgs(args, model)
      if (model) {
        if (call.lastFrame && !call.firstFrame) throw new MediaArgumentError('使用 lastFrame 时还需要提供 firstFrame。')
        if ((args.mode === 'edit' || args.mode === 'extend') && !call.referenceVideos.length) {
          throw new MediaArgumentError('编辑或延长视频时请在 videos 中提供原视频。')
        }
        if ((args.files && args.webpages) || ((args.files || args.webpages) && args.promptExtend === false)) {
          throw new MediaArgumentError('files 与 webpages 只能选一个，且需要允许模型改写提示词。')
        }
      }
      if (call.firstFrame) slots.push({ type: 'first_frame', url: call.firstFrame })
      if (call.lastFrame) slots.push({ type: 'last_frame', url: call.lastFrame })
      for (const url of call.referenceImages) slots.push({ type: 'reference_image', url })
      for (const url of call.referenceVideos) slots.push({ type: 'reference_video', url })
      for (const url of call.referenceAudios) slots.push({ type: 'reference_audio', url })
      for (const url of args.files ?? []) slots.push({ type: 'reference_file', url: url.trim() })
      for (const url of args.webpages ?? []) slots.push({ type: 'reference_webpage', url: url.trim() })
      let seconds: number | undefined = call.seconds
      if (!model && seconds === SMART_DURATION) seconds = DEFAULT_VIDEO_SECONDS
      if (args.seconds === undefined && args.mode === 'edit') seconds = undefined
      const ratio = videoRatio(args.size, call.ratio)
      parameters = { ...extras, prompt: call.prompt, seconds, resolution: call.resolution, ratio, sound: call.sound }
      break
    }
  }
  for (const slot of slots) localType(slot)
  return { parameters, slots, count }
}

/**
 * Read each selected workspace image through the session filesystem, upload once per distinct
 * content hash and preserve repeated references and their roles in the request.
 * @param input - ordered slots and paid parameters.
 * @param kind - image or video order, or speech with no references.
 * @param work - current authorized filesystem.
 * @param binding - optional account-bound asset protocol.
 * @param agent - calling agent whose latest attached images can be used.
 * @param attachments - optional local storage for immutable photo references.
 * @returns Ready-to-submit fields shared by all variations.
 */
export async function resolveMedia(
  input: MediaInput, kind: MediaKind, work: MediaWorkspace, binding: MediaBinding | undefined,
  agent: ToolExecution['agent'], attachments: Context['attachments'] | undefined,
): Promise<Record<string, unknown>> {
  const { files, signal, cwd } = work
  const max = Math.min(MAX_IMAGE_BYTES, binding?.assets?.max_bytes ?? MAX_IMAGE_BYTES)
  const handles = new Map<string, string>()
  const slots: MediaItem[] = []
  for (const item of input.slots) {
    signal.throwIfAborted()
    let url = item.url
    const mime = localType(item)
    if (url.startsWith('attachment:')) {
      const message = agent?.session.deriveMessages().findLast(entry => entry.role === 'user' && entry.source.kind === 'user'
        && entry.content.some(block => block.type === 'image'))
      const index = Number(url.slice('attachment:'.length)) - 1
      const image = message?.content.filter(block => block.type === 'image')[index]
      if (!attachments || !image) throw new MediaArgumentError('当前会话最近一次用户图片中没有这个编号，请检查附件顺序。')
      const ref = image.attachment
      if (ref.bytes > max || !['image/png', 'image/jpeg', 'image/webp', 'image/bmp'].includes(ref.mediaType)) {
        throw new MediaArgumentError('参考图附件的大小或格式不受支持。')
      }
      const { data } = await attachments.readImage(ref, signal)
      url = dataUrlOf(data, ref.mediaType)
    } else if (mime) {
      const root = await files.resolve(cwd, { signal })
      const target = await files.resolve(url, { cwd, signal })
      if (!files.contains(root, target) || files.contains(await files.resolve('.dsh', { cwd, signal }), target)) {
        throw new MediaArgumentError('参考图必须位于当前会话工作区内，且不能来自运行时目录。')
      }
      const stat = await files.stat(target, signal)
      if (stat?.type !== 'file' || (stat.size ?? 0) > max) throw new MediaArgumentError('请检查参考图的类型及文件大小。')
      url = dataUrlOf(await files.readBytes(target, signal, max), mime)
    }
    if (binding?.assets && url.startsWith('data:')) {
      const digest = createHash('sha256').update(url).digest('hex')
      url = handles.get(digest) ?? await binding.gateway.asset(url, signal)
      handles.set(digest, url)
    }
    slots.push({ type: item.type, url })
  }
  if (kind === 'image' && slots.length) return { ...input.parameters, images: slots.map(slot => slot.url) }
  if (kind === 'video') return { ...input.parameters, media: slots }
  return input.parameters
}
