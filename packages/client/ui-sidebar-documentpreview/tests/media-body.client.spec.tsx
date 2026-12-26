// @vitest-environment jsdom
import { fireEvent, render } from '@testing-library/react'
import type { UseResource } from '@deepseek-ai/dsh-client-resources/client'
import { sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MediaBody } from '../src/client/media/index.tsx'

it('uses the addressed Session and file version, retries and stops each replaced player', () => {
  const reset = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  onTestFinished(() => { reset.mockRestore() })
  const path = 'C:\\视频目录\\样本 #1 & 2.MP4'
  const content = { kind: 'renderer' as const, revision: 1, loaded: vi.fn(), failed: vi.fn(), reload: vi.fn() }
  const meta = { absolutePath: path, version: 'v+1', bytes: 64 * 1024 * 1024 }
  const props = {
    resourceAddress: sessionFileAddress('demo', path), content, t: (key: string) => key,
    useResource: (() => ({ status: 'live', value: meta, failure: undefined })) as UseResource,
  }
  const view = render(<MediaBody {...props} />)
  const video = view.container.querySelector('video')!
  expect(video.getAttribute('src')).toMatch(/^api\/workspace-media\?/u)
  expect(Object.fromEntries(new URL(video.src).searchParams)).toEqual({ sessionId: 'demo', path: 'C:/视频目录/样本 #1 & 2.MP4', v: 'v+1', revision: '1' })
  expect(video.controls).toBe(true)
  expect(video.preload).toBe('metadata')
  fireEvent.loadedMetadata(video)
  expect(content.loaded).toHaveBeenCalledWith('v+1')
  fireEvent.error(video)
  expect(content.failed).toHaveBeenCalledOnce()
  expect(view.getByRole('status').textContent).toContain('error.media')
  fireEvent.click(view.getByRole('button', { name: 'retry' }))
  expect(content.reload).toHaveBeenCalledOnce()
  view.rerender(<MediaBody {...props} content={{ ...content, revision: 2 }} />)
  expect(video.hasAttribute('src')).toBe(false)
  expect(view.queryByRole('status')).toBeNull()
  const retried = view.container.querySelector('video')!
  expect(new URL(retried.src).searchParams.get('revision')).toBe('2')
  meta.version = 'v2'
  view.rerender(<MediaBody {...props} content={{ ...content, revision: 2 }} />)
  expect(retried.hasAttribute('src')).toBe(false)
  expect(new URL(view.container.querySelector('video')!.src).searchParams.get('v')).toBe('v2')
  view.rerender(<MediaBody {...props} resourceAddress={sessionFileAddress('demo', '/work/voice.wav', 'build')} />)
  const audio = view.container.querySelector('audio')!
  expect(new URL(audio.src).searchParams.get('path')).toBe('/work/voice.wav')
  expect(new URL(audio.src).searchParams.get('hostId')).toBe('build')
  view.unmount()
  expect(audio.hasAttribute('src')).toBe(false)
  expect(reset).toHaveBeenCalledTimes(4)
})
