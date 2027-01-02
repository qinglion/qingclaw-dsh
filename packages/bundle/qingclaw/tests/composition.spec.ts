import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader, { interpolate } from '@deepseek-ai/cordis-plugin-loader'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { composeEntries, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionTitle from '@deepseek-ai/dsh-session-title'
import type SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))

interface BundleManifest {
  dsh?: { bundle?: { patch?: string | string[] } }
}

/** Load every patch declared by one bundle manifest through the production parser. */
function bundle(name: 'base' | 'web-app' | 'qingclaw') {
  const directory = join(REPOSITORY_ROOT, 'packages', 'bundle', name)
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as BundleManifest
  const declared = manifest.dsh?.bundle?.patch
  if (declared === undefined) throw new Error(`Bundle ${name} declares no patch`)
  return (typeof declared === 'string' ? [declared] : declared).flatMap(file =>
    loadOverlayPatches('QingClaw bundle composition test', join(directory, file)))
}

describe('QingClaw distribution bundle', () => {
  it('declares the QingClaw account, workbench, market, and admin plugins as production dependencies', () => {
    const manifest = JSON.parse(readFileSync(join(REPOSITORY_ROOT, 'packages/bundle/qingclaw/package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    expect(manifest.dependencies?.['@qinglion/dsh-llm-qingclaw-account']).toBe('workspace:*')
    expect(manifest.dependencies?.['@qinglion/dsh-qingclaw-skills']).toBe('workspace:*')
    expect(manifest.dependencies?.['@qinglion/dsh-qingclaw-workbench']).toBe('workspace:*')
    expect(manifest.dependencies?.['@qinglion/dsh-qingclaw-entitlement']).toBe('workspace:*')
    expect(manifest.dependencies?.['@qinglion/dsh-client-ui-qingclaw-admin']).toBe('workspace:*')
    expect(manifest.dependencies?.['@qinglion/dsh-client-ui-qingclaw-feedback']).toBe('workspace:*')
    expect(manifest.dependencies?.['@qinglion/dsh-qingclaw-creator']).toBe('workspace:*')
    expect(manifest.dependencies?.['@deepseek-ai/dsh-tool-registry-native']).toBe('workspace:*')
    expect(manifest.dependencies?.['@deepseek-ai/dsh-working-directory-context']).toBe('workspace:*')
    expect(manifest.dependencies?.['@deepseek-ai/dsh-plugin-market']).toBe('workspace:*')
    expect(manifest.dependencies?.['@deepseek-ai/dsh-client-ui-plugin-market']).toBe('workspace:*')
    expect(manifest.dependencies?.['@deepseek-ai/dsh-client-ui-brand-official']).toBe('workspace:*')
  })

  it('mounts the QingClaw entitlement gate with its state files', () => {
    const composed = composeEntries([bundle('base'), bundle('web-app'), bundle('qingclaw')])
    const entitlement = composed.find(row => row.id === 'qingclaw-entitlement')
    expect(entitlement?.name).toBe('@qinglion/dsh-qingclaw-entitlement')
    const config = entitlement?.config as Record<string, unknown> | undefined
    expect(Object.keys(config ?? {}).sort()).toEqual(['licenceFile', 'lockedFile'])
    expect(config?.lockedFile).toEqual({
      __jsExpr: "dshPath('state', 'qingclaw-entitlement', 'locked.json')",
    })
    expect(config?.licenceFile).toEqual({
      __jsExpr: "dshPath('state', 'qingclaw-entitlement', 'licence.json')",
    })
  })

  it('owns account origins and brand rows without copying the upstream roster', () => {
    const web = composeEntries([bundle('base'), bundle('web-app')])
    expect(web.find(row => row.id === 'ui-brand-official')?.name)
      .toBe('@deepseek-ai/dsh-client-ui-brand-official')

    const composed = composeEntries([bundle('base'), bundle('web-app'), bundle('qingclaw')])
    // The distribution adds exactly these rows over the web-app roster. A new
    // upstream row reaches this list only through the QingClaw patch, so an
    // unmirrored addition fails here instead of shipping unnoticed.
    const added = composed.filter(row => !web.some(upstream => upstream.id === row.id)).map(row => row.id)
    expect(added.sort()).toEqual([
      'llm-openclacky', 'llm-qingclaw-account', 'plugin-market', 'qingclaw-creator', 'qingclaw-distribution', 'qingclaw-entitlement',
      'qingclaw-skills', 'qingclaw-workbench',
      'ui-brand-qingclaw', 'ui-plugin-market', 'ui-qingclaw-account', 'ui-qingclaw-admin', 'ui-qingclaw-feedback',
      'ui-qingclaw-platform', 'ui-qingclaw-plugin-hub',
    ])
    expect(composed.find(row => row.id === 'ui-brand-official')).toMatchObject({
      name: '@deepseek-ai/dsh-client-ui-brand-official',
      disabled: true,
    })
    expect(composed.find(row => row.id === 'ui-brand-qingclaw')?.name)
      .toBe('@deepseek-ai/dsh-client-ui-brand-qingclaw')
    expect(composed.find(row => row.id === 'ui-account-notifications')?.disabled).toBe(true)
    expect(composed.find(row => row.id === 'ui-settings-account')?.config).toEqual({
      desktopOnboarding: false,
      allowApiKey: false,
      showContactItem: false,
      section: false,
    })

    const account = composed.find(row => row.id === 'deepseek-account')
    expect(account?.name).toBe('@deepseek-ai/dsh-deepseek-account')
    const accountConfig = account?.config as Record<string, unknown> | undefined
    expect(Object.keys(accountConfig ?? {}).sort()).toEqual([
      'desktopPlatform', 'harnessOrigin', 'inferenceOrigin', 'platformOrigin',
    ])
    expect(accountConfig?.inferenceOrigin).toEqual({
      __jsExpr: "process.env.QINGCLAW_PLATFORM_ORIGIN || 'https://qingclaw.com'",
    })

    expect(composed.find(row => row.id === 'llm-deepseek-account')?.disabled).toBe(true)
    expect(composed.find(row => row.id === 'llm-deepseek')?.disabled).toBe(true)
    expect(composed.find(row => row.id === 'agent-preset-registry')?.config).toEqual({ default: 'standard' })
    expect(composed.find(row => row.id === 'preset-qingclaw')).toBeUndefined()
    const standard = composed.find(row => row.id === 'preset-standard')?.config as
      { id?: string; order?: number; name?: string; plugins?: { id?: string }[] } | undefined
    expect(standard).toMatchObject({ id: 'standard', order: 1 })
    expect(standard?.name).toBeUndefined()
    expect(standard?.plugins?.some(row => row.id === 'persona')).toBe(false)

    expect(composed.find(row => row.id === 'agent-default-model')?.config).toEqual({
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
    })
    const systemPrompt = composed.find(row => row.id === 'system-prompt')?.config as Record<string, unknown> | undefined
    expect(systemPrompt?.includeHarnessIdentity).toBe(false)
    expect(String(systemPrompt?.personaPrefix)).toContain('使用用户当前消息的语言回答')
    const workspace = composed.find(row => row.id === 'workspace-controller')?.config as Record<string, unknown> | undefined
    expect(Object.keys(workspace ?? {}).sort()).toEqual(['defaultWorkspaceParent', 'documentsDirectory'])
    expect(workspace?.defaultWorkspaceParent).toBe('qingclaw')
    expect(workspace?.documentsDirectory).toHaveProperty('__jsExpr', expect.stringContaining('QINGCLAW_DESKTOP_WINDOWS_DOCUMENTS'))
    const overridden = composeEntries([bundle('base'), bundle('web-app'), bundle('qingclaw'), [
      { id: 'workspace-controller', config: { documentsDirectory: 'D:\\Custom' } },
    ]])
    expect(overridden.find(row => row.id === 'workspace-controller')?.config).toEqual({ documentsDirectory: 'D:\\Custom' })
    const model = composed.find(row => row.id === 'llm-qingclaw-account')
    expect(model?.name).toBe('@qinglion/dsh-llm-qingclaw-account')
    const modelConfig = model?.config as Record<string, unknown> | undefined
    expect(Object.keys(modelConfig ?? {}).sort()).toEqual(['catalogURL', 'ocrDiagnostics'])
    expect(JSON.stringify(modelConfig?.catalogURL)).toContain('QINGCLAW_PLATFORM_ORIGIN')

    const office = web.find(row => row.id === 'skill-office')
    expect(office?.name).toBe('@deepseek-ai/dsh-skill-office')
    expect(composed.find(row => row.id === 'skill-office')?.disabled).toBe(true)
    const skills = composed.filter(row => row.id === 'qingclaw-skills')
    expect(skills).toHaveLength(1)
    expect(skills[0]?.name).toBe('@qinglion/dsh-qingclaw-skills')
    expect(skills[0]?.config).toEqual(office?.config)
    const workbench = composed.find(row => row.id === 'qingclaw-workbench')
    expect(workbench?.name).toBe('@qinglion/dsh-qingclaw-workbench')
    const workbenchConfig = workbench?.config as Record<string, unknown> | undefined
    expect(Object.keys(workbenchConfig ?? {})).toEqual(['cacheFile'])
    expect(workbenchConfig?.cacheFile).toEqual({
      __jsExpr: "dshPath('cache', 'qingclaw-workbench', 'feed.json')",
    })


    const market = composed.find(row => row.id === 'plugin-market')
    expect(market?.name).toBe('@deepseek-ai/dsh-plugin-market')
    expect(market?.config).toBeUndefined()
    expect(composed.find(row => row.id === 'ui-plugin-market')?.name)
      .toBe('@deepseek-ai/dsh-client-ui-plugin-market')
    expect(composed.find(row => row.id === 'ui-qingclaw-admin')?.name)
      .toBe('@qinglion/dsh-client-ui-qingclaw-admin')
    expect(composed.find(row => row.id === 'ui-qingclaw-feedback')?.name)
      .toBe('@qinglion/dsh-client-ui-qingclaw-feedback')
  })

  it('keeps device sessions away from web backends while preserving anonymous fetch', () => {
    const composed = composeEntries([bundle('base'), bundle('web-app'), bundle('qingclaw')])

    expect(composed.find(row => row.id === 'web')?.config).toEqual({ searchProvider: 'qingclaw-tools', fetchProvider: 'http' })
    expect(composed.find(row => row.id === 'web-search-deepseek')).toMatchObject({
      name: '@deepseek-ai/dsh-web-search-deepseek',
      disabled: true,
    })
    expect(composed.find(row => row.id === 'web-deepseek-api')).toMatchObject({
      name: '@deepseek-ai/dsh-web-deepseek-api',
      disabled: true,
    })
    expect(composed.find(row => row.id === 'web-fetch-http')).toMatchObject({
      name: '@deepseek-ai/dsh-web-fetch-http',
    })
    expect(composed.find(row => row.id === 'web-fetch-http')?.disabled).not.toBe(true)
  })

  it.each(['deepseek-account', 'custom'])('uses the local first-message title without a second model request (%s)', async (provider) => {
    const layers = [bundle('base'), bundle('web-app')]
    const web = composeEntries(layers)
    expect(web.some(row => row.id === 'session-title-llm' && !row.disabled)).toBe(true)
    const composed = composeEntries([...layers, bundle('qingclaw')])
    const local = composed.find(row => row.id === 'session-title')
    const remote = composed.find(row => row.id === 'session-title-llm')
    if (!local || !remote) throw new Error('Missing title entries')
    expect(remote.disabled).toBe(true)
    expect(local.disabled).not.toBe(true)

    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    const loop = await mountAgentLoopTestHarness(ctx)
    const adapter = new MockAdapter([textResponse('OK')])
    ctx.llm.registerAdapter([provider], adapter)
    ctx.baseUrl = 'file:///'
    await ctx.plugin(Loader).await()
    ctx.loader.builtins.title = SessionTitle
    await ctx.loader.root.update([{ ...local, name: 'cordis:title' }, remote])
    await ctx.loader.await()

    const agent = await loop.create(SessionId('local-title'), { provider, model: 'fixture' })
    const prompt = 'Please review the rental agreement and its attachments.'
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] }))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(1)
    expect(adapter.requests[0]?.messages.find(message => message.role === 'user')?.content)
      .toEqual([{ type: 'text', text: prompt }])
    expect(ctx.sessionTitle.get(agent.session)).toMatchObject({
      title: 'Please review the rental agreement', source: { kind: 'fallback' },
    })
    expect(agent.session.snapshotEvents().map(event => event.type)).not.toContain('session/title-llm-request')
    ctx.sessionTitle.rename(agent.session, 'Manual')
    expect(ctx.sessionTitle.get(agent.session)).toMatchObject({ title: 'Manual', source: { kind: 'user' } })
  })

  it('guides scope and in-reply progress updates in standard chat and keeps blocking questions available', async () => {
    const composed = composeEntries([bundle('base'), bundle('web-app'), bundle('qingclaw')])
    const standard = composed.find(row => row.id === 'preset-standard')?.config as { plugins: { id: string }[] }
    expect(standard.plugins.find(row => row.id === 'tool-ask-user')).toEqual({
      id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user',
    })
    for (const id of ['user-questions', 'ui-user-questions']) {
      expect(composed.some(row => row.id === id && !row.disabled)).toBe(true)
    }

    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const systemPrompt = composed.find(row => row.id === 'system-prompt')?.config as NonNullable<Parameters<typeof SystemPrompt.Config>[0]>
    await mountAgentLoopTestDependencies(ctx, { systemPrompt })
    const loop = await mountAgentLoopTestHarness(ctx)
    const adapter = new MockAdapter([textResponse('OK')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await loop.create(SessionId('scope-guidance'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '帮我处理一下这批材料。' }] }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    const guidance = '仅在用户直接交办的普通主对话中遵循以下约定。计划模式、子任务和自动任务沿用各自规则。先看上下文和易查信息。'
      + '只问可行性时只回答。需求明确、细节易改或用户要求直接做时，在授权范围内执行。'
      + '若仍需用户选择，且会明显改变成果、耗时或费用，'
      + '在批量处理、深入检索或改动前单独调用 ask_user_question，只问最关键的一件事，给出选项和建议，等用户回答。'
      + '工具不可用时用文字问。跳过不算授权，不重复追问。'
      + '预计耗时较长的多步任务，首次调用工具前用一句话说明先做什么。'
      + '有实质进展、遇阻或换方案时，在下次调用工具前用一两句说明已核实的结果或困难，以及接下来要做什么。'
      + '用用户的语言把简报写在同一次回复的正文中，不逐项播报，不展示内部推理。用户只要结果时省略简报。'
      + '遇阻先交付已有结果并说明缺口，不反复尝试或擅自扩项。'
    const system = adapter.requests[0]!.messages.filter(message => message.role === 'system')
    expect(JSON.stringify(system)).toContain(guidance)
    expect(JSON.stringify(system)).toContain('Word 普通排版先加载 office，DOCX 字体、段落和页边距优先一次调用 word_format')
    expect(JSON.stringify(system)).toContain('排版核验用文档结构，不为检查转 PDF、截图或渲染页面')
    expect(JSON.stringify(system)).toContain('只调字体、段距或页边距无需署名')
    expect(JSON.stringify(system)).toContain('生成修订前确认署名，单稿先用 word_inspect 定位再用 word_redline 合批处理')
    expect(JSON.stringify(system)).toContain('已有原稿和清洁稿可用 word_compare')
    expect(JSON.stringify(system)).toContain('Word 文档修订')
    expect(JSON.stringify(system)).toContain('不得把普通替换称为留痕修订')
  })

  it('keeps the upstream preset roster while fitting standard to the deployment persona', () => {
    const upstream = composeEntries([bundle('base'), bundle('web-app')])
    const qingclaw = composeEntries([bundle('base'), bundle('web-app'), bundle('qingclaw')])

    expect(qingclaw.find(row => row.id === 'qingclaw-distribution')).toMatchObject({
      name: '@deepseek-ai/dsh-qingclaw-bundle',
    })
    for (const id of ['preset-ptc', 'preset-cordis']) {
      const upstreamPreset = upstream.find(row => row.id === id)
      const qingclawPreset = qingclaw.find(row => row.id === id)
      expect(qingclawPreset?.config).toEqual(upstreamPreset?.config)
      const config = qingclawPreset?.config as { plugins?: { id?: string; config?: Record<string, unknown> }[] } | undefined
      const web = config?.plugins?.find(row => row.id === 'tool-web')
      expect(web?.config).toMatchObject({ fetch: true })
    }

    // Preserve the upstream roster and order except for the deployment persona
    // and the local Word reader and preview resolution.
    const upstreamStandard = upstream.find(row => row.id === 'preset-standard')?.config as
      { plugins?: { id?: string }[] } | undefined
    const standard = qingclaw.find(row => row.id === 'preset-standard')?.config as
      { plugins?: { id?: string; config?: Record<string, unknown> }[] } | undefined
    const shipped = upstreamStandard?.plugins?.filter(row => row.id !== 'persona')
    expect(shipped?.find(row => row.id === 'tool-document')).toEqual({
      id: 'tool-document', name: '@deepseek-ai/dsh-tool-document',
    })
    expect(standard?.plugins).toEqual(shipped?.map((row) => {
      if (row.id === 'tool-fs') return { ...row, config: { documentPreviews: true } }
      if (row.id === 'tool-document') return { ...row, config: { wordPreviewDpi: 96 } }
      return row
    }))

    const minimal = qingclaw.find(row => row.id === 'preset-minimal')
    const minimalConfig = minimal?.config as { plugins?: { id?: string }[] } | undefined
    expect(minimalConfig?.plugins?.some(row => row.id === 'tool-web')).toBe(false)
  })

  it('keeps the upstream feedback command and dialog independent of the sidebar QR code', () => {
    const upstream = composeEntries([bundle('base'), bundle('web-app')])
    const qingclaw = composeEntries([bundle('base'), bundle('web-app'), bundle('qingclaw')])

    for (const id of ['command-feedback', 'ui-message-feedback']) {
      const row = upstream.find(entry => entry.id === id)
      expect(row).toBeDefined()
      expect(row?.disabled).not.toBe(true)
      expect(qingclaw.find(entry => entry.id === id)).toEqual(row)
    }

    const sidebar = qingclaw.find(entry => entry.id === 'ui-qingclaw-feedback')
    expect(sidebar).toMatchObject({ name: '@qinglion/dsh-client-ui-qingclaw-feedback' })
    expect(sidebar?.disabled).not.toBe(true)
  })

  it('retains lightweight Chat with the QingClaw identity and isolates account imports from the desktop grant', () => {
    const layers = [bundle('base'), bundle('web-app')]
    const upstream = composeEntries(layers)
    const entries = composeEntries([...layers, bundle('qingclaw')])
    const chat = (rows: typeof entries) => rows.find(row => row.id === 'preset-chat')?.config as {
      plugins: { id: string; config?: { prefix?: string } }[]
    }
    const original = chat(upstream)
    const current = chat(entries)
    const persona = current.plugins.find(row => row.id === 'persona')
    expect(persona?.config?.prefix).toContain('青狮龙虾')
    expect(persona?.config?.prefix).not.toContain('DeepSeek')
    const upstreamPersona = original.plugins.find(row => row.id === 'persona')
    if (!upstreamPersona?.config || !persona?.config?.prefix) throw new Error('Missing Chat persona')
    upstreamPersona.config.prefix = persona.config.prefix
    expect(current.plugins).toContainEqual({
      id: 'tool-registry-native', name: '@deepseek-ai/dsh-tool-registry-native', config: { allow: ['web_search', 'web_fetch'] },
    })
    expect(current).toEqual(original)
    expect(entries.find(row => row.id === 'agent-preset-registry')?.config).toEqual({ default: 'standard' })
    const chatImport = entries.find(row => row.id === 'deepseek-chat-import')
    expect(chatImport).toMatchObject({ isolate: { deepseekAccount: true } })
    expect(chatImport).toHaveProperty('config.stagingDirectory', expect.anything())
    expect(entries.find(row => row.id === 'ui-cua')).toBeDefined()
    expect(entries.find(row => row.id === 'ui-plugin-manager')?.config).toMatchObject({ showOfficialEntry: false })
  })

  it('groups tools between progress replies and folds the replies with the completed work', () => {
    const shared = [bundle('base'), bundle('web-app')]
    const layers = [...shared, bundle('qingclaw')]
    const desktop = loadOverlayPatches('desktop', join(REPOSITORY_ROOT, 'apps/desktop-host/cordis.patch.yml'))
    const policy = loadOverlayPatches('qingclaw', join(REPOSITORY_ROOT, 'packages/bundle/qingclaw/desktop.patch.yml'))
    expect(composeEntries(shared).find(row => row.id === 'ui-chat')?.config).toBeUndefined()
    for (const profiles of [layers, [...layers, desktop, policy]]) {
      expect(composeEntries(profiles).find(row => row.id === 'ui-chat')?.config)
        .toEqual({ transcriptView: 'standard', foldedReplies: 'final' })
      const saved = { transcriptView: 'compact', foldedReplies: 'all', collapseTiming: 'next-input' }
      expect(composeEntries([...profiles, [{ id: 'ui-chat', config: saved }]]).find(row => row.id === 'ui-chat')?.config)
        .toEqual(saved)
    }
  })

  it('keeps installed qualification workspaces inside the desktop Harness home', () => {
    const layers = [bundle('base'), bundle('web-app'), bundle('qingclaw')]
    const config = composeEntries(layers).find(row => row.id === 'workspace-controller')?.config as Record<string, unknown>
    const root = join(REPOSITORY_ROOT, 'synthetic-home')
    const read = (name: string): unknown => {
      const ctx = new Context()
      ctx.provide('profileContext', { name })
      ctx.provide('dshPath', (...segments: string[]) => join(root, ...segments))
      onTestFinished(async () => { await ctx.fiber.dispose() })
      return interpolate(ctx, config.documentsDirectory)
    }
    vi.stubEnv('QINGCLAW_DESKTOP_UPDATE_QUALIFICATION', '1')
    onTestFinished(() => { vi.unstubAllEnvs() })
    expect(read('desktop')).toBe(join(root, 'state', 'update-qualification', 'documents'))
    expect(read('web')).toBeUndefined()
    expect(read('cli')).toBeUndefined()
    vi.stubEnv('QINGCLAW_DESKTOP_UPDATE_QUALIFICATION', '0')
    vi.stubEnv('QINGCLAW_DESKTOP_WINDOWS_DOCUMENTS', root)
    expect(read('desktop')).toBe(process.platform === 'win32' ? root : undefined)
  })

  it('defaults OCR counters to desktop only and keeps a saved opt-out across the desktop overlay', () => {
    const layers = [bundle('base'), bundle('web-app'), bundle('qingclaw')]
    const desktop = loadOverlayPatches('desktop', join(REPOSITORY_ROOT, 'apps/desktop-host/cordis.patch.yml'))
    const policy = loadOverlayPatches('qingclaw', join(REPOSITORY_ROOT, 'packages/bundle/qingclaw/desktop.patch.yml'))
    const id = 'llm-qingclaw-account'
    const read = (name: string, entries: ReturnType<typeof composeEntries>): unknown => {
      const ctx = new Context()
      ctx.provide('profileContext', { name })
      onTestFinished(async () => { await ctx.fiber.dispose() })
      const config = entries.find(row => row.id === id)?.config as Record<string, unknown>
      return interpolate(ctx, config.ocrDiagnostics)
    }
    expect(read('desktop', composeEntries([...layers, desktop, policy]))).toBe(true)
    expect(read('desktop', composeEntries([...layers, desktop, [{ id, config: { ocrDiagnostics: false } }], policy]))).toBe(false)
    expect(read('web', composeEntries(layers))).toBe(false)
    expect(read('cli', composeEntries(layers))).toBe(false)
  })

  it('disables remote configuration and the minimum splash duration only on QingClaw Desktop', () => {
    const desktop = loadOverlayPatches('desktop', join(REPOSITORY_ROOT, 'apps/desktop-host/cordis.patch.yml'))
    const policy = loadOverlayPatches('qingclaw', join(REPOSITORY_ROOT, 'packages/bundle/qingclaw/desktop.patch.yml'))
    const shared = [bundle('base'), bundle('web-app')]
    const qingclaw = [...shared, bundle('qingclaw')]
    const browser = composeEntries(qingclaw)
    const installed = composeEntries([...qingclaw, desktop, policy])
    expect(composeEntries([...shared, desktop]).find(row => row.id === 'remote-config')).toMatchObject({ disabled: false })
    expect(browser.find(row => row.id === 'remote-config')).toBeUndefined()
    expect(installed.find(row => row.id === 'remote-config')).toMatchObject({ disabled: true })
    expect(installed.some(row => row.id === 'session-title' && !row.disabled)).toBe(true)
    expect(installed.find(row => row.id === 'session-title-llm')).toMatchObject({ disabled: true })
    expect(browser.find(row => row.id === 'ui-brand-qingclaw')).not.toHaveProperty('config.minVisibleMs')
    expect(installed.find(row => row.id === 'ui-brand-qingclaw')).toMatchObject({ config: { minVisibleMs: 0 } })
  })

  it('uses the QingClaw Host exporter only for explicit feedback in Web and Desktop', () => {
    const layers = [bundle('base'), bundle('web-app'), bundle('qingclaw')]
    const desktop = loadOverlayPatches('desktop', join(REPOSITORY_ROOT, 'apps/desktop-host/cordis.patch.yml'))
    const policy = loadOverlayPatches('qingclaw', join(REPOSITORY_ROOT, 'packages/bundle/qingclaw/desktop.patch.yml'))
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const exporter = { url: 'https://collector.example/v1/logs' }
    ctx.provide('qingclawFeedbackExporter', exporter)
    for (const profiles of [layers, [...layers, desktop, policy]]) {
      const row = composeEntries(profiles).find(entry => entry.id === 'session-telemetry-otel')
      expect(row?.disabled).not.toBe(true)
      expect(row?.inject).toEqual(['qingclawFeedbackExporter'])
      expect(interpolate(ctx, row?.config)).toEqual({ mode: 'FEEDBACK_ONLY', exporter })
    }
  })

  it('disables upstream DeepSeek telemetry and request metadata only in QingClaw', () => {
    const telemetryRows = [
      ['desktop-product-telemetry', '@deepseek-ai/dsh-host-product-telemetry-otel'],
      ['product-analytics', '@deepseek-ai/dsh-client-product-analytics'],
      ['ui-settings-session-log', '@deepseek-ai/dsh-client-ui-settings-session-log'],
      ['session-log-deepseek', '@deepseek-ai/dsh-session-log-deepseek'],
      ['plugin-package-inventory-deepseek', '@deepseek-ai/dsh-plugin-package-inventory-deepseek'],
    ] as const

    const upstream = composeEntries([bundle('base'), bundle('web-app')])
    const qingclaw = composeEntries([bundle('base'), bundle('web-app'), bundle('qingclaw')])

    for (const [id, name] of telemetryRows) {
      const upstreamRow = upstream.find(row => row.id === id)
      const qingclawRow = qingclaw.find(row => row.id === id)

      expect(upstreamRow).toMatchObject({ name })
      expect(upstreamRow?.disabled).not.toBe(true)
      expect(qingclawRow).toMatchObject({
        name,
        disabled: true,
      })
      expect(qingclawRow?.config).toEqual(upstreamRow?.config)
    }
  })
})
