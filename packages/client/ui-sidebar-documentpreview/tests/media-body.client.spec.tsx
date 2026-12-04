// @vitest-environment jsdom
import { fireEvent, render } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { MediaBody } from '../src/client/media/index.tsx'

it('plays local file bytes, reports decoder errors, and releases each preview on replacement and close', () => {
  const create = vi.fn((blob: Blob) => 'blob:local/' + blob.type)
  const revoke = vi.fn()
  class MediaURL extends URL {
    static override createObjectURL = create
    static override revokeObjectURL = revoke
  }
  vi.stubGlobal('URL', MediaURL)
  try {
    const props = { resourceAddress: 'dsh-resource://file/session/demo/clip.mp4',
      content: { kind: 'bytes' as const, data: new Uint8Array([1]) }, t: (key: string) => key }
    const view = render(<MediaBody {...props} />)
    const video = view.container.querySelector('video')!
    expect(video.getAttribute('src')).toBe('blob:local/video/mp4')
    expect(video.controls).toBe(true)
    fireEvent.error(video)
    expect(view.getByRole('status').textContent).toBe('unsupportedFile')
    view.rerender(<MediaBody {...props} resourceAddress="dsh-resource://file/session/demo/voice.wav" />)
    expect(revoke).toHaveBeenCalledWith('blob:local/video/mp4')
    expect(view.container.querySelector('audio')?.getAttribute('src')).toBe('blob:local/audio/wav')
    expect(view.queryByRole('status')).toBeNull()
    view.unmount()
    expect(revoke).toHaveBeenCalledWith('blob:local/audio/wav')
  } finally { vi.unstubAllGlobals() }
})
