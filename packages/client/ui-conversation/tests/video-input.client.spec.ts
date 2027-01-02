// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { isVideoFile, sampleTimes, uploadName, videoRoute } from '../src/client/video-input.ts'

describe('video drafts', () => {
  const mp4 = new File(['clip'], 'stage.MP4')
  const webm = new File(['clip'], 'stage', { type: 'video/webm' })
  const video = ['text', 'image', 'video']

  it('recognizes files from both browser MIME and desktop name', () => {
    expect(isVideoFile(mp4)).toBe(true)
    expect(isVideoFile(webm)).toBe(true)
    expect(uploadName(webm)).toBe('stage.video')
    expect(uploadName(mp4)).toBe('stage.MP4')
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

describe('model-selected frame positions', () => {
  it('paginates a single timeline without restarting sampling at each page', () => {
    const request = { clip: 'clip', start: 10, end: 91, count: 81, offset: 0 }
    const pages = [0, 30, 60].map(offset => sampleTimes(100, { ...request, offset }))
    expect(pages.map(page => page.length)).toEqual([30, 30, 21])
    pages.flat().forEach((time, i) => expect(time).toBeCloseTo(i + 10.5, 10))
  })

  it('can revisit an exact instant and rejects a bad interval or offset', () => {
    const request = { clip: 'clip', start: 4.375, end: 4.375, count: 1, offset: 0 }
    expect(sampleTimes(20, request)).toEqual([4.375])
    expect(() => sampleTimes(20, { ...request, offset: 1 })).toThrow()
    expect(() => sampleTimes(20, { ...request, end: 3 })).toThrow()
    expect(() => sampleTimes(20, { ...request, count: 0 })).toThrow()
  })
})
