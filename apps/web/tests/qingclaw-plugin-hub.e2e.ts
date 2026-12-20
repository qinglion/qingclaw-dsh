/** The composer's plugin menu scrolls without moving its material or search field. */
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold, watchConsole } from './scaffold.ts'
import { connectFreshWorkspaceZh, startWithComposerPresetNoticeDismissed, startWithSessionPanelHidden } from './support.ts'

it('keeps the last plugin readable and reachable in short and narrow windows', async () => {
  const scaffold = await launchWebScaffold({
    extraOverlayPath: fileURLToPath(new URL('./qingclaw-plugin-hub.overlay.yml', import.meta.url)),
    extraInstallAnchors: [fileURLToPath(new URL('../../../packages/client/qingclaw-plugin-hub/package.json', import.meta.url))],
    profile: { packages: [{ dir: fileURLToPath(new URL('./fixtures/plugins/demo-plugin-hub', import.meta.url)), enabled: true }] },
  })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: 'zh-CN', hasTouch: true })
  await startWithSessionPanelHidden(page)
  await startWithComposerPresetNoticeDismissed(page)
  const tripwire = watchConsole(page)
  await page.goto(scaffold.authenticatedUrl)
  await connectFreshWorkspaceZh(page, scaffold.workspaceCwd)
  const trigger = page.locator('button[aria-label="插件"][aria-haspopup="menu"]')
  const search = page.getByRole('searchbox', { name: '搜索插件' })
  const last = page.getByRole('menuitem', { name: '北大法宝' })
  const card = page.locator('[data-menu-material]').filter({ has: search })
  for (const viewport of [{ width: 849, height: 542 }, { width: 390, height: 650 }, { width: 640, height: 360 }]) {
    const touch = viewport.width === 390
    await page.setViewportSize(viewport)
    await page.emulateMedia({ colorScheme: touch ? 'light' : 'dark' })
    if (touch) await trigger.tap()
    else await trigger.click()
    await search.waitFor()
    expect(await search.inputValue()).toBe('')
    expect(await search.evaluate(node => node === document.activeElement)).toBe(!touch)
    const originalTop = await search.evaluate(node => node.getBoundingClientRect().top)
    await last.scrollIntoViewIfNeeded()
    // Scrolling the card itself used to carry its absolutely positioned material away.
    const geometry = await card.evaluate((node) => {
      const bounds = node.getBoundingClientRect()
      const material = node.querySelector(':scope > [aria-hidden="true"]')?.getBoundingClientRect()
      return {
        fits: bounds.left >= 0 && bounds.right <= window.innerWidth && bounds.top >= 0 && bounds.bottom <= window.innerHeight,
        bottom: bounds.bottom,
        uncovered: bounds.bottom - (material?.bottom ?? 0),
      }
    })
    expect(geometry.fits).toBe(true)
    expect(geometry.bottom).toBeLessThanOrEqual(await trigger.evaluate(node => node.getBoundingClientRect().top))
    expect(geometry.uncovered).toBeLessThanOrEqual(1)
    expect(await search.evaluate(node => node.getBoundingClientRect().top)).toBeCloseTo(originalTop, 0)
    if (touch) await last.tap()
    else await last.click()
    expect(await page.locator('body').getAttribute('data-picked-plugin')).toBe('北大法宝')
    await trigger.click()
    await last.scrollIntoViewIfNeeded()
    await search.fill('ocr')
    expect(await page.getByRole('menuitem').allTextContents()).toEqual(['本地 OCR（仅 Mac）', '本地 OCR（仅 Win）'])
    await search.fill('ocr Win')
    await search.press('Enter')
    await search.waitFor({ state: 'hidden' })
    expect(await page.locator('body').getAttribute('data-picked-plugin')).toBe('本地 OCR（仅 Win）')
  }
  expect(tripwire.pageErrors).toEqual([])
})
