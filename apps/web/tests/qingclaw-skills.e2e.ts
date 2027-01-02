/** Real Host, isolated personal skill files, QingClaw navigation and composer. */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { ReplayOverrideDoc } from '@deepseek-ai/dsh-llm-replay'
import { launchWebScaffold, watchConsole, webSnapshotMode } from './scaffold.ts'
import { connectFreshWorkspaceZh, startWithSessionPanelHidden, startWithComposerPresetNoticeDismissed } from './support.ts'

it.skipIf(webSnapshotMode() === 'record')('stages the built-in creator, then manages and invokes a personal skill by its Chinese alias', async () => {
  const origin = 'https://platform.example'
  vi.stubEnv('QINGCLAW_PLATFORM_ORIGIN', origin)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const fetch = globalThis.fetch
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const href = url instanceof Request ? url.url : url.toString()
    if (href === origin + '/workbenches/index.json') return Response.json({ schemaVersion: 1, workbenches: [] })
    return fetch(url, init)
  })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const replayDir = await mkdtemp(join(tmpdir(), 'qingclaw-skills-replay-'))
  onTestFinished(() => rm(replayDir, { recursive: true, force: true }))
  const replayOverride = join(replayDir, 'replay.override.json')
  const reply = '已核对合同。'
  const question = '你希望这个技能帮你完成什么任务？'
  const replay: ReplayOverrideDoc = [question, reply].map(text => ({
    kind: 'chunks',
    chunks: [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text },
      { type: 'block-end', index: 0, block: { type: 'text', text } },
      { type: 'usage', usage: { inputTokens: 256, outputTokens: 16 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
  }))
  await writeFile(replayOverride, JSON.stringify(replay))
  const scaffold = await launchWebScaffold({
    replayFixture: join(replayDir, 'override-only.jsonl'),
    replayOverride,
    extraOverlayPath: ['qingclaw-hero', 'qingclaw-experimental', 'qingclaw-plugin-hub', 'qingclaw-skills'].map(name =>
      fileURLToPath(new URL(`./${name}.overlay.yml`, import.meta.url))),
    extraInstallAnchors: ['client/ui-brand-qingclaw', 'client/qingclaw-platform', 'client/qingclaw-workbench', 'client/qingclaw-plugin-hub',
      'skill/qingclaw-skills'].map(name => fileURLToPath(new URL(`../../../packages/${name}/package.json`, import.meta.url))),
    profile: { packages: [{ dir: fileURLToPath(new URL('./fixtures/plugins/demo-plugin-hub', import.meta.url)), enabled: true }] },
  })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 820 } })
  page.setDefaultTimeout(9000)
  await startWithSessionPanelHidden(page)
  await startWithComposerPresetNoticeDismissed(page)
  const tripwire = watchConsole(page)
  await page.goto(scaffold.authenticatedUrl)
  await page.locator('html').evaluate((root) => { root.setAttribute('data-platform', 'darwin') })
  await connectFreshWorkspaceZh(page, scaffold.workspaceCwd)
  const trigger = page.locator('button[aria-label="技能"][aria-haspopup="menu"]')
  const composer = page.locator('[data-composer-input][contenteditable="true"]').last()
  await composer.fill('请核对这份合同')
  await trigger.click()
  await page.getByRole('menuitem', { name: /办公文档/ }).waitFor()
  await page.keyboard.press('Escape')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const tab = (name: string) => page.getByRole('tab', { name, exact: true })
  await button('青狮插件·技能').click()
  await tab('技能').click()
  await page.getByRole('article', { name: '办公文档' }).waitFor()
  expect(await page.getByRole('tab').count()).toBe(4)
  expect(await page.getByRole('heading', { name: '青狮插件·技能' }).count()).toBe(0)
  expect(await tab('内置').getAttribute('aria-selected')).toBe('true')
  expect(await button('删除技能').count()).toBe(0)
  await tab('内置').press('ArrowRight')
  expect(await tab('我的').getAttribute('aria-selected')).toBe('true')
  await tab('我的').press('Home')
  await page.getByRole('article', { name: '使用指南' }).waitFor()
  const checkFit = async () => {
    expect(await page.locator('html').evaluate(root => root.scrollWidth <= root.clientWidth)).toBe(true)
  }
  await page.setViewportSize({ width: 390, height: 660 })
  await checkFit()
  await page.setViewportSize({ width: 1280, height: 820 })
  await tab('我的').click()
  expect(await button('导入技能').count()).toBe(0)
  await button('创建技能').click()
  const modal = page.getByRole('dialog')
  await composer.waitFor()
  expect(await modal.count()).toBe(0)
  const skillChip = composer.locator('[data-composer-chip="qingclaw-skill"]')
  await expect.poll(() => skillChip.innerText()).toBe('技能创建助手')
  const draft = await composer.innerText()
  expect(draft).toContain('请核对这份合同')
  expect(draft).toContain('帮我创建一个技能，先问我想让它做什么。')
  expect(draft).not.toContain('qingclaw-skill-creator')
  const creating = scaffold.whenTurnSettled()
  await composer.press('Enter')
  const creation = scaffold.ctx.sessions.get(await creating)
  expect(creation?.snapshotEvents().some(event => event.type === 'user/message'
    && event.data.source.kind === 'skill-invocation' && event.data.source.name === 'qingclaw-skill-creator'
    && event.data.content.some(block => block.type === 'text' && block.text.includes('create_skill.py')))).toBe(true)
  await page.getByText(question, { exact: false }).first().waitFor()
  const sentSkills = page.locator('[data-ref-chip="skill"]')
  await expect.poll(() => sentSkills.first().innerText()).toBe('技能创建助手')

  // Seed an independent personal skill for alias, activation and removal coverage.
  const source = '---\nname: contract-check\ndescription: 核对合同条款，列出需要确认的期限与金额。\n---\n\n核对条款。'
  await mkdir(join(scaffold.harnessHome, 'skills'), { recursive: true })
  await writeFile(join(scaffold.harnessHome, 'skills/contract-check.md'), source)
  scaffold.ctx.skills.invalidateCache()
  await composer.fill('请核对这份合同')
  await button('青狮插件·技能').click()
  await tab('技能').click()
  await tab('我的').click()
  await page.getByRole('article', { name: 'contract-check' }).getByRole('button', { name: '设置别名' }).click()
  await modal.getByRole('textbox', { name: '中文别名' }).fill('合同核对')
  await modal.getByRole('button', { name: '保存' }).click()
  const card = page.getByRole('article', { name: '合同核对' })
  await card.waitFor()
  await page.emulateMedia({ colorScheme: 'dark' })
  await card.getByRole('button', { name: '设置别名' }).click()
  await modal.getByRole('button', { name: '取消' }).click()
  await card.getByRole('switch').click()
  await card.getByText('已停用').waitFor()
  await card.getByRole('switch').click()
  await card.getByRole('button', { name: '使用' }).click()
  await composer.waitFor()
  await expect.poll(() => skillChip.innerText()).toBe('合同核对')
  expect(await composer.innerText()).toContain('请核对这份合同')
  await composer.fill('请列出付款期限')
  await trigger.click()
  const search = page.getByRole('searchbox', { name: /搜索技能/ })
  await search.fill('合同核对')
  await page.getByRole('menuitem', { name: '合同核对', exact: true }).waitFor()
  await search.press('Enter')
  await expect.poll(() => skillChip.innerText()).toBe('合同核对')
  expect(await composer.innerText()).toContain('请列出付款期限')
  expect(await composer.innerText()).not.toContain('/contract-check')
  expect(await readFile(join(scaffold.harnessHome, 'skills/contract-check.md'), 'utf8')).toBe(source)
  await page.setViewportSize({ width: 390, height: 660 })
  await trigger.click()
  await search.fill('contract-check')
  await page.getByRole('menuitem', { name: '合同核对', exact: true }).waitFor()
  await checkFit()
  const bounds = await search.boundingBox()
  expect(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390).toBe(true)
  await search.press('Escape')
  await page.setViewportSize({ width: 1280, height: 820 })
  const settled = scaffold.whenTurnSettled()
  await composer.press('Enter')
  const session = scaffold.ctx.sessions.get(await settled)
  const injected = session?.snapshotEvents().flatMap(event => event.type === 'user/message'
    && event.data.source.kind === 'skill-invocation' && event.data.source.name === 'contract-check'
    ? event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []) : []).join('')
  expect(injected).toContain('核对条款。')
  await page.getByText(reply, { exact: false }).first().waitFor()
  await expect.poll(() => sentSkills.last().innerText()).toBe('合同核对')
  await button('青狮插件·技能').click()
  await tab('技能').click()
  await tab('我的').click()
  const deleteSkill = card.getByRole('button', { name: '删除技能' })
  const instruction = join(scaffold.harnessHome, 'skills/contract-check.md')
  await deleteSkill.click()
  await modal.getByRole('button', { name: '确认删除' }).waitFor()
  expect(await modal.innerText()).toContain('合同核对 (/contract-check)')
  expect(await readFile(instruction, 'utf8')).toBe(source)
  await modal.getByRole('button', { name: '取消' }).click()
  await card.waitFor()
  expect(await readFile(instruction, 'utf8')).toBe(source)
  await deleteSkill.click()
  await modal.getByRole('button', { name: '确认删除' }).click()
  await page.getByText('还没有个人技能').waitFor()
  await expect(readFile(instruction, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  expect(tripwire.pageErrors).toEqual([])
})
