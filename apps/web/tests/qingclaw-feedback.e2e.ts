/** The sidebar is local. The upstream Session dialog releases only submitted feedback. */
import { once } from 'node:events'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import { captureStableAria, compareOrRefreshGolden, launchWebScaffold, seedSession, webSnapshotMode } from './scaffold.ts'
import { startWithComposerPresetNoticeDismissed, ZH_BROWSER_LOCALE } from './support.ts'

it('separates WeChat contact from upstream session feedback and automatic failure reports', async () => {
  const logs: string[] = []
  const collector = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      logs.push(Buffer.concat(chunks).toString())
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    })
  })
  collector.listen(0, '127.0.0.1')
  await once(collector, 'listening')
  onTestFinished(() => new Promise<void>((resolve) => { collector.close(() => { resolve() }) }))
  const address = collector.address()
  if (!address || typeof address === 'string') throw new Error('Missing collector address')
  const world = await launchWebScaffold({
    telemetryUrl: `http://127.0.0.1:${address.port}/auth-api/v0/dsh/feedback/v1/logs`,
    telemetryScheduledDelayMillis: 10,
    extraOverlayPath: fileURLToPath(new URL('./qingclaw-feedback.overlay.yml', import.meta.url)),
    extraInstallAnchors: [fileURLToPath(new URL('../../../packages/client/qingclaw-feedback/package.json', import.meta.url))],
  })
  onTestFinished(() => world.close())
  const raw = await readFile(new URL('../../../snapshots/web/navigation-panes/session.v3.jsonl', import.meta.url), 'utf8')
  await seedSession(world, raw, 'feedback-archive-seed')
  const requests: string[] = []
  const archives: string[] = []
  const fetch = globalThis.fetch
  const ok = (id: string) => Response.json({
    code: 0, data: { biz_code: 0, biz_data: { feedback_id: id } },
  })
  vi.stubGlobal('fetch', async (url: URL | RequestInfo, init?: RequestInit) => {
    const href = url instanceof Request ? url.url : url.toString()
    if (href === 'https://qingclaw.com/auth-api/v0/dsh/session-archives') {
      archives.push(href)
      return new Response(null, { status: 403 })
    }
    if (href !== 'https://qingclaw.com/auth-api/v0/dsh/feedback') return fetch(url, init)
    if (typeof init?.body !== 'string') return new Response(null, { status: 400 })
    requests.push(init.body)
    const draft = JSON.parse(init.body) as { submission_id: string }
    return ok(draft.submission_id)
  })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const grant = vi.spyOn(world.ctx.deepseekAccount, 'getPlatformSession')
    .mockResolvedValue({ origin: 'https://qingclaw.com', token: 'local-test-only', userId: null })
  onTestFinished(() => { grant.mockRestore() })
  const executablePath = process.env.DSH_PLAYWRIGHT_EXECUTABLE_PATH
  const browser = await chromium.launch(executablePath ? { executablePath } : {})
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: ZH_BROWSER_LOCALE, viewport: { width: 1200, height: 850 }, colorScheme: 'light' })
  page.setDefaultTimeout(12_000)
  await startWithComposerPresetNoticeDismissed(page)
  await page.goto(world.authenticatedUrl)
  const open = page.getByRole('button', { name: '意见反馈', exact: true })
  await open.waitFor()
  const search = page.getByRole('button', { name: '搜索会话' })
  if (await search.getAttribute('aria-expanded') !== 'true') await search.click()
  await page.getByRole('textbox', { name: '搜索会话', exact: true }).fill('WATERFALL')
  await page.getByRole('tree', { name: '搜索结果' }).getByRole('treeitem').click()
  await page.getByText('FIRST_DONE', { exact: true }).waitFor({ timeout: 15_000 })
  await open.click()
  const dialog = page.getByRole('dialog', { name: '意见反馈' })
  const qr = dialog.getByRole('img', { name: '创始人镐赞微信二维码' })
  await qr.waitFor()
  await expect.poll(() => qr.evaluate(node => node instanceof HTMLImageElement && node.naturalWidth > 0)).toBe(true)
  expect(await dialog.getByRole('textbox').count()).toBe(0)
  expect(await dialog.getByRole('checkbox').count()).toBe(0)
  const form = await captureStableAria(page, '[role="dialog"]', world.workspaceCwd)
  const golden = fileURLToPath(new URL('./expected/qingclaw-feedback/form.expected.md', import.meta.url))
  await compareOrRefreshGolden(golden, form, webSnapshotMode())
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await expect.poll(() => open.evaluate(el => el === document.activeElement)).toBe(true)
  const input = page.locator('[data-composer-input]').first()
  await page.emulateMedia({ colorScheme: 'dark' })
  await input.fill('/')
  const feedback = page.getByRole('option', { name: '反馈 feedback 发送关于当前会话的反馈' })
  await feedback.waitFor()
  await feedback.click()
  const session = page.getByRole('dialog', { name: '提交反馈' })
  const details = session.getByRole('textbox', { name: '反馈详情' })
  await details.fill('已取消的草稿')
  await page.keyboard.press('Escape')
  await session.waitFor({ state: 'hidden' })
  expect(logs).toHaveLength(0)
  await input.fill('/feedback')
  await input.press('Enter')
  await details.waitFor()
  expect(await details.inputValue()).toBe('')
  await page.setViewportSize({ width: 390, height: 700 })
  await session.getByRole('button', { name: '产品功能与交互' }).click()
  await details.fill('示例反馈')
  expect(await session.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await session.getByRole('button', { name: '提交', exact: true }).click()
  await page.getByText('感谢你的反馈', { exact: true }).waitFor()
  await expect.poll(() => logs.join(''), { timeout: 10_000 }).toContain('示例反馈')
  const wire = logs.join('')
  expect(wire).toContain('FIRST_DONE')
  expect(wire).toContain('feedback/record')
  expect(wire).toContain('product-interaction')
  expect(wire).not.toContain('已取消的草稿')
  expect(requests).toHaveLength(0)
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1)
  expect(JSON.parse(requests[0]!)).toMatchObject({ category: 'diagnostic', diagnostics: { events: [{ error_code: 'OFFLINE' }] } })
  expect(archives).toHaveLength(0)
}, 120_000)
