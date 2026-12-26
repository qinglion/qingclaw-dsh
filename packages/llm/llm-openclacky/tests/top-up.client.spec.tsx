// @vitest-environment jsdom
import { fireEvent, within } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import type { ProviderCardExtrasOwnerProps } from '@deepseek-ai/dsh-client-ui-settings-models/client'
import * as openclacky from '../src/client/index.ts'

it.each([
  ['zh', '获取 API Key'],
  ['en', 'Get API key'],
] as const)('opens the vendor API key page only from the built-in provider card (%s)', async (language, label) => {
  const runtime = await SlotTestRuntime.create()
  onTestFinished(() => runtime.dispose())
  const locale = new LocaleRuntime(runtime.ctx)
  locale.setLocale(language)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  await runtime.mount(openclacky)

  // A custom route may carry exactly the built-in provider's name and route ID.
  const card = (ns: string): ProviderCardExtrasOwnerProps => ({
    provider: { provider: 'openclacky', displayName: 'OpenClacky', settingsNs: ns, settingsPath: [], active: true },
    configured: true,
    keyConfigured: false,
  })
  await runtime.root.declare({
    'settings.models.provider-card': { kind: 'keyed', scope: 'root' },
  }, ({ renderSlot }) => <>
    {['llm-openclacky', 'llm-pi-ai'].map(ns => <section key={ns} aria-label={ns}>
      {renderSlot('settings.models.provider-card', card(ns), { entryKey: ns })}
    </section>)}
  </>)
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  onTestFinished(() => { open.mockRestore() })
  const view = runtime.renderRoot()
  expect(within(view.getByRole('region', { name: 'llm-pi-ai' })).queryByRole('button')).toBeNull()
  expect(open).not.toHaveBeenCalled()
  fireEvent.click(within(view.getByRole('region', { name: 'llm-openclacky' })).getByRole('button', { name: label }))
  expect(open).toHaveBeenCalledExactlyOnceWith('https://www.openclacky.com/llm_keys', '_blank', 'noopener,noreferrer')
})
