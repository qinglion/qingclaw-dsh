// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { isVideoFile, videoRoute } from '../src/client/video-input.ts'

describe('video drafts', () => {
  const mp4 = new File(['clip'], 'stage.MP4')
  const webm = new File(['clip'], 'stage', { type: 'video/webm' })
  const video = ['text', 'image', 'video']

  it('recognizes files from both browser MIME and desktop name', () => {
    expect(isVideoFile(mp4)).toBe(true)
    expect(isVideoFile(webm)).toBe(true)
    expect(isVideoFile(new File(['clip'], 'stage.mp4.txt'))).toBe(false)
  })

  it('requires vision and uses frames for mixed clips or image-only models', () => {
    expect(videoRoute([mp4], ['text'])).toBe('unsupported')
    expect(videoRoute([mp4], ['text', 'video'])).toBe('unsupported')
    expect(videoRoute([mp4], ['text', 'image'])).toBe('frames')
    expect(videoRoute([mp4, webm], video)).toBe('frames')
    expect(videoRoute([mp4], video)).toBe('native')
  })

  it('applies the gateway size limit across all clips together', () => {
    const clip = new File(['clip'], 'large.mp4')
    Object.defineProperty(clip, 'size', { value: 8 * 1024 * 1024 })
    expect(videoRoute([clip, clip], video)).toBe('native')
    expect(videoRoute([clip, clip, mp4], video)).toBe('frames')
  })
})
