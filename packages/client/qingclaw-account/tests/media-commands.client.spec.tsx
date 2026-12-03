// @vitest-environment jsdom
import type { Context } from '@deepseek-ai/cordis'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import type { CommandRowProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { CommandClaim, DraftAttachmentId } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { SessionInputShell } from '@deepseek-ai/dsh-client-ui-conversation/src/client/input/facade.ts'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { chooseMediaMode, MediaCommandView, MediaModeSelect } from '../src/client/MediaCommands.tsx'
import type { ComponentProps } from 'react'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('switches a typed draft between image, video, speech and regular chat, preserving its attachment', async () => {
  const shell = new SessionInputShell({
    actx: {} as Context,
    defaultSink: async () => ({ kind: 'success' }),
    commandAttachments: { serialize: async () => [], release: () => {}, unsupportedNotice: token => token },
  })
  const resolve = vi.fn(async (token: string): Promise<CommandClaim> => ({
    name: token.slice(1), token: token + ' ', hint: token, submit: async () => ({ kind: 'success' }),
  }))
  shell.setDraft('松林的晨光')
  shell.addAttachments(['forest' as DraftAttachmentId])
  const view = render(<MediaModeSelect {...({} as ComponentProps<typeof MediaModeSelect>)}
    t={key => key} inputActions={shell.actions} useInput={bindSnapshotSelector(shell.state)}
    choose={(command, signal) => chooseMediaMode(shell, resolve, command, signal, 'unavailable')} />)
  try {
    const picker = screen.getByRole('combobox')
    for (const mode of ['image', 'video', 'speech', '']) {
      fireEvent.change(picker, { target: { value: mode } })
      await waitFor(() => expect(shell.snapshot.draft).toBe((mode ? '/' + mode + ' ' : '') + '松林的晨光'))
      expect(shell.snapshot.attachmentIds).toEqual(['forest'])
      expect(shell.snapshot.claim?.name).toBe(mode || undefined)
    }
  } finally { view.unmount(); shell.dispose() }
})

function resultProps(name: string, result: object) {
  return {
    ...({} as CommandRowProps),
    node: { kind: 'command' as const, time: 0, seq: 1, commandId: 'c1' as CommandRowProps['node']['commandId'],
      name, args: '  一朵云', outcome: { kind: 'success' as const, text: JSON.stringify(result) } },
    t: (key: string) => key,
  }
}

it('retries an existing video ticket through the owner bridge and renders its playable result', async () => {
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response('', { status: 401 }))
    .mockResolvedValueOnce(Response.json({ id: 'mc_movie', status: 'completed', data: [{ url: 'https://assets.test/cloud.mp4' }] }))
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  render(<MediaCommandView {...resultProps('video', { id: 'mc_movie', status: 'queued' })} />)
  expect((await screen.findByRole('alert')).textContent).toContain('401')
  fireEvent.click(screen.getByRole('button', { name: 'mediaRetry' }))
  const player = await screen.findByLabelText('video', { selector: 'video' })
  expect(player.getAttribute('src')).toBe('https://assets.test/cloud.mp4')
  expect(player.hasAttribute('controls')).toBe(true)
  expect(send).toHaveBeenCalledTimes(2)
  for (const [url, init] of send.mock.calls) {
    expect((url as URL).pathname + (url as URL).search).toBe('/api/qingclaw-media/result?id=mc_movie')
    expect(init?.method ?? 'GET').toBe('GET')
  }
})

it('previews only secure output URLs and renders speech with playback controls', () => {
  const result = { id: 'mc_artifact', status: 'completed', data: [
    { url: 'file:///etc/passwd' }, { url: 'garbled' }, { url: 'https://secret@assets.test/foo' }, { url: 'https://assets.test/output' },
  ] }
  const view = render(<MediaCommandView {...resultProps('image', result)} />)
  expect(screen.getAllByRole('link')).toHaveLength(1)
  expect(screen.getByRole('img').getAttribute('src')).toBe('https://assets.test/output')
  view.rerender(<MediaCommandView {...resultProps('speech', result)} />)
  expect(screen.getByLabelText('audio', { selector: 'audio' }).hasAttribute('controls')).toBe(true)
})
