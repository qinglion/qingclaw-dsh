/** Exercise the real QingClaw catalog, the Plugins workspace and the contributed discovery tab together. */
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import { launchWebScaffold, watchConsole } from './scaffold.ts'
import { openSettings, startWithSessionPanelHidden, startWithComposerPresetNoticeDismissed } from './support.ts'

it('opens experimental plugins directly from the QingClaw catalog and returns after a detail visit', async () => {
  const origin = 'https://platform.example'
  vi.stubEnv('QINGCLAW_PLATFORM_ORIGIN', origin)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const fetch = globalThis.fetch
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const href = url instanceof Request ? url.url : url.toString()
    if (href === origin + '/workbenches/index.json') return Response.json({ schemaVersion: 1, workbenches: [] })
    if (href === origin + '/api/workbench-feed') {
      return Response.json({ schema_version: 1, latest_videos: [], featured_courses: [] })
    }
    return fetch(url, init)
  })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const scaffold = await launchWebScaffold({
    extraOverlayPath: ['qingclaw-hero', 'qingclaw-experimental'].map(name =>
      fileURLToPath(new URL(`./${name}.overlay.yml`, import.meta.url))),
    extraInstallAnchors: ['ui-brand-qingclaw', 'qingclaw-platform', 'qingclaw-workbench'].map(name =>
      fileURLToPath(new URL(`../../../packages/client/${name}/package.json`, import.meta.url))),
    profile: {
      packages: [{ dir: fileURLToPath(new URL('./fixtures/plugins/fixture-bundle', import.meta.url)) }],
      bundles: ['@deepseek-ai/dsh-experimental-plugin-market-bundle'],
    },
  })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 820 } })
  await startWithSessionPanelHidden(page)
  await startWithComposerPresetNoticeDismissed(page)
  const tripwire = watchConsole(page)
  await page.goto(scaffold.authenticatedUrl)
  await page.locator('html').evaluate((node) => { node.setAttribute('data-platform', 'darwin') })
  await page.getByRole('navigation', { name: '全局面板' }).getByRole('button', { name: '青狮插件·技能', exact: true }).click()
  const entry = page.getByRole('button', { name: '实验性插件', exact: true })
  await entry.waitFor()
  await entry.click()
  const panel = page.locator('[data-plugin-panel]')
  const group = panel.locator('[data-mine-group="experimental"]')
  await group.waitFor()
  const heading = panel.getByRole('heading', { name: '实验性插件', exact: true })
  expect(await heading.evaluate(node => node.getBoundingClientRect().width)).toBeGreaterThan(40)
  expect(await panel.getByRole('tab').count()).toBe(0)
  expect(await panel.getByRole('button', { name: /添加插件/ }).count()).toBe(0)
  expect(await panel.locator('[data-mine-group="installed"]').count()).toBe(0)
  const search = panel.getByRole('searchbox', { name: '搜索插件名称' })
  await search.fill('开发者工具')
  expect(await group.locator('[data-plugin-package]').count()).toBe(1)
  await group.getByRole('button', { name: '开发者工具', exact: true }).click()
  await panel.locator('[data-plugin-detail="@deepseek-ai/dsh-experimental-inspector-profile"]').waitFor()
  const back = panel.getByRole('button', { name: '返回插件', exact: true })
  await back.click()
  await entry.waitFor()
  await entry.click()
  await group.waitFor()
  expect(await search.inputValue()).toBe('')
  await page.setViewportSize({ width: 390, height: 690 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await panel.locator('nav[data-mobile]').waitFor()
  await back.click({ trial: true })
  await group.getByRole('button', { name: '开发者工具', exact: true }).click()
  await panel.getByRole('button', { name: '返回插件列表', exact: true }).click()
  await search.waitFor()
  await back.click()
  await entry.waitFor()
  await page.setViewportSize({ width: 1280, height: 820 })
  await openSettings(page, 'zh')
  await page.getByRole('button', { name: '插件管理', exact: true }).click()
  await panel.getByRole('tab', { name: '发现' }).waitFor()
  await panel.locator('[data-mine-group="installed"]').waitFor()
  await panel.getByRole('button', { name: '添加插件', exact: true }).waitFor()
  expect(tripwire.pageErrors).toEqual([])
})
