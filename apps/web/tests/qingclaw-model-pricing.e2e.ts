/** Keyless browser coverage for time-limited model prices through the Host catalog and built composer. */
import { fileURLToPath } from 'node:url'
import { LlmAdapter, type LlmModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { chromium, type Browser } from 'playwright'
import { expect, it } from 'vitest'
import { launchWebScaffold, watchConsole, webSnapshotMode } from './scaffold.ts'
import { connectFreshWorkspaceZh, ZH_BROWSER_LOCALE } from './support.ts'

class PriceCatalog extends LlmAdapter {
  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const quote = {
      schedule: 'time_of_use_v1', period: 'off_peak', validUntil: Date.now() + 600_000,
      peakDays: [1, 2, 3, 4, 5], peakWindows: ['09:00-12:00', '14:00-18:00'], excludeHolidays: true,
      input: 1000, cache: 20, output: 4000, halfPrice: true,
    } as const
    return [
      { provider, id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', rate: 0.5, pricing: quote },
      { provider, id: 'sample-model', name: '示例文本模型', rate: 1.5, pricing: {
        ...quote, input: 3000, cache: null, output: 7000, halfPrice: false,
        peakDays: [1, 3, 7], peakWindows: ['08:15-10:10', '21:30-24:00'], excludeHolidays: false,
      } },
      { provider, id: 'fixed', name: '固定价模型', rate: 0.0005 },
    ]
  }

  override async *stream(): AsyncIterable<StreamChunk> { throw new Error('catalog-only scenario') }
}

it.skipIf(webSnapshotMode() === 'record')('shows compact period labels and price multiples without schedule notes in the assembled model menu', async () => {
  const scaffold = await launchWebScaffold({
    extraOverlayPath: fileURLToPath(new URL('./fixtures/model-badge/account.overlay.yml', import.meta.url)),
    replayFixture: fileURLToPath(new URL('./fixtures/model-badge/session.v4.jsonl', import.meta.url)),
    replayProvidersOnly: true,
    replayProviders: [{ id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] }],
  })
  let browser: Browser | undefined
  try {
    scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter(['deepseek-account'], new PriceCatalog()), 'price catalog')
    browser = await chromium.launch()
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: ZH_BROWSER_LOCALE })
    const tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await connectFreshWorkspaceZh(page, scaffold.workspaceCwd)
    const trigger = page.getByRole('button', { name: /^选择模型/ })
    await trigger.click()
    await page.getByRole('menuitem', { name: /^模型/ }).click()
    const menu = page.getByRole('menu', { name: '模型', exact: true })
    const flash = menu.getByRole('menuitemradio').filter({ hasText: 'DeepSeek V4.1 Flash' })
    await flash.getByText('闲时', { exact: true }).waitFor({ timeout: 10_000 })
    expect(await flash.getByText('0.50×').count()).toBe(1)
    const custom = menu.getByRole('menuitemradio').filter({ hasText: '示例文本模型' })
    expect(await custom.getByText('闲时', { exact: true }).count()).toBe(1)
    expect(await custom.getByTitle('每百万 Token 额度 · 普通输入 3000 · 输出 7000').textContent()).toBe('1.50×')
    expect(await menu.getByText('0.0005×').count()).toBe(1)
    expect(await menu.getByRole('note').count()).toBe(0)
    expect(await menu.getByText(/北京时间|1× = Flash/).count()).toBe(0)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
    expect(tripwire.warnings).toEqual([])
    expect(tripwire.pageErrors).toEqual([])
  } finally {
    try { await browser?.close() }
    finally { await scaffold.close() }
  }
})
