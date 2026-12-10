// @vitest-environment jsdom
/** Workbench operation failures, rendered outside the market panel. */
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { WorkbenchNoticeToast, type WorkbenchNoticeProps } from '../src/client/WorkbenchNoticeToast.tsx'
import { NS, zh } from '../src/client/locales.ts'
import type { WorkbenchNotice } from '../src/client/workbench-plugin-store.ts'

afterEach(() => { cleanup(); vi.useRealTimers() })

const t: TranslateNS<typeof NS> = (key, values) => {
  const message = (zh as Record<string, string>)[key] ?? key
  return message.replace(/\{(\w+)\}/g, (token, name: string) => values?.[name]?.toString() ?? token)
}

function mount(notice: WorkbenchNotice | undefined) {
  const dismissNotice = vi.fn()
  const useNotice: WorkbenchNoticeProps['useNotice'] = select => select(notice)
  render(<WorkbenchNoticeToast useNotice={useNotice} dismissNotice={dismissNotice} t={t} />)
  return { dismissNotice }
}

it('shows nothing while the market reports no failure', () => {
  mount(undefined)
  expect(screen.queryByRole('alert')).toBeNull()
})

it('shows the localized failure and dismisses it after the reader had time to read it', () => {
  vi.useFakeTimers()
  const { dismissNotice } = mount({ key: 'installError', seq: 1 })
  expect(screen.getByRole('alert').textContent).toBe(zh.installError)
  act(() => { vi.runAllTimers() })
  expect(dismissNotice).toHaveBeenCalledOnce()
})

it('shows the rejected plugin and runtime versions instead of suggesting a retry', () => {
  mount({ key: 'incompatibleVersion', seq: 1, pluginName: '智能化阅卷', versions: { version: '0.3.1', runtimeVersion: '0.2.3-alpha.4' } })
  expect(screen.getByRole('alert').textContent).toBe('智能化阅卷 · 插件 0.3.1 与青狮龙虾内核 0.2.3-alpha.4 不兼容。请等待插件发布兼容版本。')
})
