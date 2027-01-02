// @vitest-environment jsdom
/** The plugin occupies a sidebar footer cell and hosts its dialog above the shell. */
import { afterEach, expect, vi } from 'vitest'
import { ClientRoster, createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import * as feedbackPlugin from '../src/client/index.ts'
import { FeedbackAction } from '../src/client/FeedbackAction.tsx'
import manifest from '../package.json' with { type: 'json' }

const roster = ClientRoster.of([...webApp.rows, { name: manifest.name, inject: manifest.dsh.client.inject, immediately: false }])
const it = createClientTest({ roster, provide: { [manifest.name]: feedbackPlugin } })

afterEach(() => { vi.unstubAllGlobals() })

it('adds the footer feedback control and removes both registrations on unload', async ({ start }) => {
  const c = await start()
  await vi.waitFor(() => {
    expect(c.ctx.slots.entries('sidebar.footer.action').some(entry => entry.component === FeedbackAction)).toBe(true)
  })
  const entry = c.ctx.slots.entries('sidebar.footer.action').find(row => row.component === FeedbackAction)!
  expect(entry.options.order).toBe(40)
  expect(entry.locale).toBe('qingclaw.feedback')
  const overlay = c.ctx.slots.entries('shell.overlay').find(row => row.options.id === 'qingclaw-feedback')
  expect(Object.keys(overlay?.inject?.() ?? {}).sort()).toEqual(['close', 'hooks'])
  await c.unload(manifest.name)
  expect(c.ctx.slots.entries('sidebar.footer.action').some(row => row.component === FeedbackAction)).toBe(false)
  expect(c.ctx.slots.entries('shell.overlay').some(row => row.options.id === 'qingclaw-feedback')).toBe(false)
}, 120_000)

it('keeps the QR dialog available on desktop versions without diagnostic export', async ({ start }) => {
  vi.stubGlobal('dshDesktop', { protocolVersion: 1 })
  const c = await start()
  const overlay = c.ctx.slots.entries('shell.overlay').find(row => row.options.id === 'qingclaw-feedback')
  expect(overlay?.inject?.()).not.toHaveProperty('exportDiagnostics')
}, 120_000)

it('exposes the native export action only through the feedback overlay on Desktop', async ({ start }) => {
  const exportDiagnostics = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('dshDesktop', { protocolVersion: 1, exportDiagnostics })
  const c = await start()
  const overlay = c.ctx.slots.entries('shell.overlay').find(row => row.options.id === 'qingclaw-feedback')
  expect(Object.keys(overlay?.inject?.() ?? {}).sort()).toEqual(['close', 'exportDiagnostics', 'hooks'])
  const action = overlay?.inject?.().exportDiagnostics as (() => Promise<void>) | undefined
  expect(exportDiagnostics).not.toHaveBeenCalled()
  expect(action).toBe(exportDiagnostics)
  await action?.()
  expect(exportDiagnostics).toHaveBeenCalledExactlyOnceWith()
}, 120_000)
