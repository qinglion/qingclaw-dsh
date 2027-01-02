// @vitest-environment jsdom
/** The overlay projects the shared dialog and closes it through the store command. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { FeedbackDialogEntry, type FeedbackDialogEntryProps } from '../src/client/FeedbackDialogEntry.tsx'
import { en, zh, type FeedbackKey } from '../src/client/locales.ts'

afterEach(cleanup)
function mount(open: boolean, copy: Record<FeedbackKey, string> = zh, exportDiagnostics?: () => Promise<void>) {
  const close = vi.fn()
  const props: FeedbackDialogEntryProps = {
    ...({} as GlobalStandardProps),
    useDialog: selector => selector({ open }),
    close,
    ...(exportDiagnostics && { exportDiagnostics }),
    t: key => copy[key as FeedbackKey],
  }
  render(<FeedbackDialogEntry {...props} />)
  return close
}
it('renders nothing while the dialog is closed', () => {
  mount(false)
  expect(screen.queryByRole('dialog')).toBeNull()
})
it.each([en, zh])('shows the QR code under the localized title and hint', (copy) => {
  mount(true, copy)
  const dialog = screen.getByRole('dialog', { name: copy.entry })
  expect(dialog.textContent).toContain(copy.description)
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.getAllByRole('button')).toHaveLength(1)
  expect(screen.queryByRole('button', { name: copy.exportDiagnostics })).toBeNull()
  expect(dialog.textContent).not.toContain(copy.exportHint)
  expect(screen.getByRole('img', { name: copy.qrAlt }).getAttribute('src')).toBeTruthy()
})
it.each(['close', 'escape'] as const)('closes through %s', (action) => {
  const close = mount(true)
  if (action === 'escape') fireEvent.keyDown(document, { key: 'Escape' })
  else fireEvent.click(screen.getByRole('button', { name: zh.close }))
  expect(close).toHaveBeenCalledOnce()
})
it.each([en, zh])('keeps the feedback dialog open while the native export runs and after cancellation', async (copy) => {
  const pending = Promise.withResolvers<undefined>()
  const request = vi.fn(() => pending.promise)
  const close = mount(true, copy, request)
  const button = screen.getByRole('button', { name: copy.exportDiagnostics })
  expect(screen.getByRole('img', { name: copy.qrAlt }).getAttribute('src')).toBeTruthy()
  expect(screen.getByText(copy.exportHint)).toBeTruthy()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(button)
  fireEvent.click(button)
  expect(request).toHaveBeenCalledExactlyOnceWith()
  expect(button.hasAttribute('disabled')).toBe(true)
  await act(async () => { pending.resolve(undefined) })
  expect(button.hasAttribute('disabled')).toBe(false)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(close).not.toHaveBeenCalled()
})
it('offers retry after a native bridge failure without exposing the error contents', async () => {
  const request = vi.fn().mockRejectedValueOnce(new Error('private path')).mockResolvedValueOnce(undefined)
  mount(true, zh, request)
  const button = screen.getByRole('button', { name: zh.exportDiagnostics })
  fireEvent.click(button)
  expect((await screen.findByRole('alert')).textContent).toBe(zh.exportFailed)
  expect(screen.getByRole('dialog').textContent).not.toContain('private path')
  fireEvent.click(button)
  expect(await screen.findByText(zh.exportHint)).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
})
