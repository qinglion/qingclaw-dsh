// @vitest-environment jsdom
/** QingClaw Platform pages: where credits, usage, and the licence upgrade actually live. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { apply } from '../src/client/index.ts'

const published = { usageUrl: 'https://qingclaw.test/usage', topUpUrl: 'https://qingclaw.test/top_up' }

/** Boot the plugin over a signed-in account, optionally with a native Platform host. */
function bench(options: { signedOut?: boolean; native?: boolean; links?: { usageUrl: string; topUpUrl: string } } = {}) {
  const ctx = new Context()
  onTestFinished(() => {
    vi.restoreAllMocks()
    return ctx.fiber.dispose()
  })
  const page = vi.fn((_page: string, _onClose: (reason: string) => void) => () => {})
  const view = options.signedOut === true ? undefined
    : { status: 'credential-stored' as const, attempt: null, links: options.links ?? published }
  ctx.provide('accountUi', {
    getSnapshot: () => ({ view, failed: false }),
    ...options.native === true ? { openPlatformPage: page } : {},
  } as never)
  apply(ctx)
  return { ctx, page }
}

it('opens each page in a browser tab at the section that owns it', () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const { ctx } = bench()
  ctx.qingclawPlatform.open('top-up')
  expect(open).toHaveBeenLastCalledWith('https://qingclaw.test/usage#quota', '_blank', 'noopener,noreferrer')
  ctx.qingclawPlatform.open('pricing')
  expect(open).toHaveBeenLastCalledWith('https://qingclaw.test/#pricing', '_blank', 'noopener,noreferrer')
  ctx.qingclawPlatform.open('usage')
  expect(open).toHaveBeenLastCalledWith('https://qingclaw.test/usage', '_blank', 'noopener,noreferrer')
})

it('reports the return on the window focus after opening a tab', () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const { ctx } = bench()
  const returned = vi.fn()
  ctx.qingclawPlatform.open('top-up', returned)
  expect(open).toHaveBeenCalledOnce()
  expect(returned).not.toHaveBeenCalled()
  window.dispatchEvent(new Event('focus'))
  expect(returned).toHaveBeenCalledOnce()
  window.dispatchEvent(new Event('focus'))
  expect(returned).toHaveBeenCalledOnce()
})

it('opens nothing without a published usage link', () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const { ctx } = bench({ signedOut: true })
  ctx.qingclawPlatform.open('top-up')
  expect(open).not.toHaveBeenCalled()
})

it('opens nothing when the account publishes an empty usage link', () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const { ctx } = bench({ links: { usageUrl: '', topUpUrl: '' } })
  ctx.qingclawPlatform.open('pricing')
  expect(open).not.toHaveBeenCalled()
})

it('opens checkout in the browser when the account command exists without a desktop view', () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const { ctx, page } = bench({ native: true })
  ctx.qingclawPlatform.open('top-up')
  expect(page).not.toHaveBeenCalled()
  expect(open).toHaveBeenCalledWith('https://qingclaw.test/usage#quota', '_blank', 'noopener,noreferrer')
})

it('uses the native host when the application owns one', () => {
  vi.stubGlobal('dshPlatform', {})
  onTestFinished(() => { vi.unstubAllGlobals() })
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const { ctx, page } = bench({ native: true })
  const returned = vi.fn()
  ctx.qingclawPlatform.open('pricing', returned)
  expect(page).toHaveBeenCalledWith('pricing', expect.any(Function))
  expect(open).not.toHaveBeenCalled()
  const close = page.mock.calls[0]![1] as (reason: 'returned' | 'superseded') => void
  close('superseded')
  expect(returned).not.toHaveBeenCalled()
  close('returned')
  expect(returned).toHaveBeenCalledOnce()
  ctx.qingclawPlatform.open('top-up')
  expect(page).toHaveBeenLastCalledWith('top-up', expect.any(Function))
  expect(open).not.toHaveBeenCalled()
})
