/** Decode only browser-owned video drafts from the requesting conversation. */
import type { Context } from '@deepseek-ai/cordis'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { assertImageCapableRoute, IMAGE_VALUE_SCHEMA, imageRefFromValue } from './read-image.ts'

/**
 * Register a paginated frame sampler alongside the ordinary image reader.
 * @param ctx - host context with the image attachment store.
 */
export function applyVideoFramesTool(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'video_frames',
    description: 'Read a local video attachment as a timestamped contact sheet, without sound. Choose the total number of frames for your question. Inspect an overview, then sample a narrower time interval or a single instant for detail. Follow next_offset with the same parameters for more sheets. Do not infer unseen events.',
    parameters: {
      clip: { type: 'string', required: true, description: 'Exact clip ID from the user attachment. No paths or URLs.' },
      count: { type: 'integer', required: true, description: 'Total samples across the requested interval, including subsequent sheets.' },
      start: { type: 'number', description: 'Start in seconds. Defaults to zero.' },
      end: { type: 'number', description: 'End in seconds. Defaults to the end of the clip. To inspect one instant, set count to 1 and end equal to start.' },
      offset: { type: 'integer', description: 'Use next_offset from a previous result. Defaults to zero.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          summary: { type: 'string', required: true },
          image: { ...IMAGE_VALUE_SCHEMA, required: true },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: value.summary },
        { type: 'image', attachment: imageRefFromValue(value.image) },
      ],
    },
    async execute({ clip, count, start = 0, end, offset = 0 }, exec) {
      const agent = exec.agent
      if (!agent) throw new ToolContextUnavailableError('Video frames require an active conversation.')
      if (!/^sha256:[a-f0-9]{64}$/u.test(clip) || !Number.isSafeInteger(count) || count < 1
        || !Number.isSafeInteger(offset) || offset < 0 || offset >= count || !Number.isFinite(start) || start < 0
        || (end !== undefined && (!Number.isFinite(end) || end < start || (end === start && count !== 1)))) {
        throw new ToolArgsError(['Check the clip ID, total sample count, interval and page offset.'])
      }
      await assertImageCapableRoute(ctx, exec, 'video attachment')
      const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(60_000)])
      const sheet = await ctx.waterfall(scopeTarget(agent, agent), 'video-frames/request',
        { agent, signal, clip, count, offset, start, ...(end === undefined ? {} : { end }) },
        async () => { throw new ToolContextUnavailableError('Reattach the video in this conversation to inspect it.') })
      signal.throwIfAborted()
      if (!sheet || typeof sheet.jpeg !== 'string' || sheet.jpeg.length > 2 * 1024 * 1024
        || !Number.isFinite(sheet.duration) || sheet.duration <= 0 || !Array.isArray(sheet.times)
        || !sheet.times.length || sheet.times.length > Math.min(count - offset, 30)
        || sheet.times.some(time => !Number.isFinite(time) || time < 0 || time > sheet.duration)) {
        throw new ToolContextUnavailableError('Invalid video frame sheet.')
      }
      const ref = await ctx.attachments.saveImage({ data: Buffer.from(sheet.jpeg, 'base64'), mediaType: 'image/jpeg', name: 'video-frames.jpg' })
      const next = offset + sheet.times.length
      return {
        summary: 'Duration ' + sheet.duration + 's. Samples ' + (offset + 1) + '–' + next + ' of ' + count
          + ' in row order (seconds): ' + sheet.times.map(time => time.toFixed(3)).join(', ')
          + (next < count ? '. next_offset=' + next : '. End of requested samples.'),
        image: { attachmentId: ref.attachmentId, mediaType: ref.mediaType, bytes: ref.bytes, width: ref.width, height: ref.height },
      }
    },
  }))
}
