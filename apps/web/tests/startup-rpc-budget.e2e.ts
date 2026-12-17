// Bound shared settings reads and verify that Web Search only requests its
// providers and credential metadata once the user opens its page.
import type { Browser, Page, Request } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

/** One eager read plus one first-connection reset closes the pre-subscription commit window. */
const DESCRIBE_BUDGET = 2

let scaffold: WebScaffold
let browser: Browser
let page: Page

beforeAll(async () => {
  scaffold = await launchWebScaffold()
  browser = await chromium.launch()
})

afterAll(async () => {
  await page?.close()
  await browser?.close()
  await scaffold?.close()
})

describe('startup RPC budget', () => {
  it('refreshes shared settings but leaves Web Search reads to the first visit', async () => {
    page = await newEnglishPage(browser)
    watchConsole(page)
    const calls: string[] = []
    const credentials: string[][] = []
    const pending = new Set<Request>()
    const webSearchRequests = new Set<Request>()
    let settingsFinished = 0
    page.on('request', (request) => {
      const url = new URL(request.url())
      if (!url.pathname.startsWith('/api/')) return
      const method = url.pathname.slice('/api/'.length)
      calls.push(method)
      pending.add(request)
      if (method === 'credentials/describe') {
        const body = request.postDataJSON() as { payload: { args: { refs: string[] } } }
        const refs = body.payload.args.refs
        credentials.push(refs)
        // Models requests batch references; the Web Search card asks for this one key.
        if (refs.length === 1 && refs[0] === 'DEEPSEEK_API_KEY') {
          webSearchRequests.add(request)
        }
      }
    })
    page.on('requestfinished', (request) => {
      pending.delete(request)
      if (new URL(request.url()).pathname === '/api/settings/describe') settingsFinished++
    })
    page.on('requestfailed', request => pending.delete(request))
    await page.goto(scaffold.authenticatedUrl)
    await page.getByRole('textbox', { name: 'Choose workspace' }).waitFor({ timeout: 30_000 })
    await expect.poll(() => settingsFinished, { timeout: 30_000 }).toBeGreaterThanOrEqual(DESCRIBE_BUDGET)
    await expect.poll(() => pending.size, { timeout: 30_000 }).toBe(0)
    const describeCount = calls.filter(method => method === 'settings/describe').length
    expect(describeCount, `startup /api calls:\n${calls.join('\n')}`).toBe(DESCRIBE_BUDGET)
    expect(webSearchRequests.size, `startup credential references:\n${JSON.stringify(credentials)}`).toBe(0)
    expect(calls).not.toContain('web/listProviders')

    await page.getByRole('navigation', { name: 'Global panels' }).getByRole('button', { name: 'Plugins', exact: true }).click()
    await page.getByRole('button', { name: 'View Web search and fetch', exact: true }).click()
    await page.locator('#plugin-config-web-search-provider').waitFor()
    await expect.poll(() => webSearchRequests.size).toBe(1)
    expect(calls.filter(method => method === 'web/listProviders')).toHaveLength(1)
  })
})
