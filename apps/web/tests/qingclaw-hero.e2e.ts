import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold, watchConsole } from './scaffold.ts'
import { connectFreshWorkspaceZh, startWithComposerPresetNoticeDismissed, startWithSessionPanelHidden } from './support.ts'

it('hides the preview badge only on the QingClaw desktop home', async () => {
  const scaffold = await launchWebScaffold({
    extraOverlayPath: fileURLToPath(new URL('./qingclaw-hero.overlay.yml', import.meta.url)),
    extraInstallAnchors: [fileURLToPath(new URL('../../../packages/client/ui-brand-qingclaw/package.json', import.meta.url))],
  })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: 'zh-CN' })
  await startWithSessionPanelHidden(page)
  await startWithComposerPresetNoticeDismissed(page)
  const tripwire = watchConsole(page)
  await page.goto(scaffold.authenticatedUrl)
  const headline = page.getByText('律师 AI 助理', { exact: true })
  const badge = page.getByText('预览版', { exact: true })
  await headline.waitFor()
  await badge.waitFor()
  // The Electron preload marks the shared Web document before the first workspace opens.
  await page.locator('html').evaluate((root) => { root.setAttribute('data-platform', 'darwin') })
  expect(await badge.isVisible()).toBe(false)
  expect(await headline.isVisible()).toBe(true)
  await connectFreshWorkspaceZh(page, scaffold.workspaceCwd)
  await page.locator('html').evaluate((root) => { root.setAttribute('data-platform', 'win32') })
  expect(await badge.isVisible()).toBe(false)
  expect(await headline.isVisible()).toBe(true)
  await page.locator('html').evaluate((root) => { root.removeAttribute('data-platform') })
  expect(await badge.isVisible()).toBe(true)
  expect(tripwire.pageErrors).toEqual([])
})
