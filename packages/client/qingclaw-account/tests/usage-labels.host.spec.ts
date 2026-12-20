import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import * as Account from '../src/index.ts'
import { getUsageSummary } from '../src/usage.ts'
import { USAGE_PATH, type UsageReceipt } from '../src/usage-protocol.ts'

const base = 'https://shell.example/'
const stamp = '2026-12-20T16:25:00+08:00'
const model = { model: 'deepseek-flash', kind: 'text' }
const subtotal = { charged_micro: '9007199254740993', settled_count: 1 }
const session = { session_id: 'case:1', ...subtotal }
const order = {
  ...model, session_id: session.session_id, charged_micro: subtotal.charged_micro, turn: 1, step: 1, closed_at: stamp,
  input_tokens: 12, cache_read_tokens: 6, output_tokens: 6, units: 0,
}
const snapshot: UsageReceipt = {
  period: 'month', as_of: stamp, ...subtotal,
  unassigned_micro: '0', unassigned_count: 0, unassigned_turn_micro: '0', unassigned_turn_count: 0,
  session_count: 1, turn_count: 0, total_count: 1,
  models: [{ ...model, ...subtotal }], sessions: [session], turns: [], orders: [order],
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function mount(receipt: unknown = snapshot) {
  const home = await mkdtemp(join(tmpdir(), 'qingclaw-usage-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const grant = { origin: 'https://account.example', token: 'test', userId: 'u1', requestHeaders: {} }
  ctx.provide('deepseekAccount', { getPlatformSession: async () => grant })
  await ctx.plugin(Connection).await()
  await ctx.plugin(Account).await()
  const connection = ctx.connection
  const shared = connection.createSharedFetchHandler('/api')
  const fetch = (url: URL, init?: RequestInit) => shared.fetch(new Request(url, init), connection.browserPeer)
  vi.stubGlobal('document', { baseURI: base })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch })
  const website = vi.fn(async (_url: URL, _init: RequestInit) =>
    Response.json({ code: 0, data: { biz_code: 0, biz_data: receipt } }))
  vi.stubGlobal('fetch', website)
  const path = join(home, 'qingclaw-usage-labels.json')
  const request = (search = '') => fetch(new URL(USAGE_PATH + search, base))
  return { path, request, website }
}

function file(labels: Record<string, unknown>) {
  return JSON.stringify({ version: 1, labels })
}

it('adds exact local names to both views without sending them upstream or exposing other entries', async () => {
  const { path, request, website } = await mount()
  const label = '记忆测试 · 交叉检索'
  await writeFile(path, file({ 'case:1': ' ' + label + ' ', 'case:10': 'private', 'Case:1': 'private', '': 'private' }))
  expect(await (await request()).json()).toEqual({ ...snapshot, local_tasks: [['case:1', label]] })
  const result = await getUsageSummary({})
  expect(result.sessions).toEqual([{
    sessionId: 'case:1', taskLabel: label, chargedMicro: subtotal.charged_micro, settledCount: 1,
  }])
  expect(result.orders[0]).toMatchObject({ sessionId: 'case:1', taskLabel: label, chargedMicro: subtotal.charged_micro })
  for (const [url, init] of website.mock.calls) {
    expect(url.href).toBe('https://account.example/auth-api/v0/dsh/model/usage_summary')
    expect(init.body).toBeUndefined()
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({ 'x-dsh-auth-token': 'test' })
  }
  await writeFile(path, file({ 'Case:1': label, 'case:10': label }))
  expect(await (await request()).json()).toEqual(snapshot)
})

it('matches independent order pages, never an unassigned ID or a query with no rows', async () => {
  const { path, request, website } = await mount({ ...snapshot, sessions: [] })
  await writeFile(path, file({ 'case:1': '任务', '': 'private' }))
  const result = await getUsageSummary({ sessionPage: 2 })
  expect(result.sessions).toEqual([])
  expect(result.orders[0]?.taskLabel).toBe('任务')
  const unassigned = {
    ...snapshot, session_count: 0, sessions: [], orders: [{ ...order, session_id: '', turn: 0 }],
    unassigned_micro: subtotal.charged_micro, unassigned_count: 1,
  }
  const empty = {
    ...snapshot, session_count: 0, sessions: [], orders: [], models: [], charged_micro: '0', settled_count: 0, total_count: 0,
  }
  website.mockResolvedValueOnce(Response.json({ code: 0, data: { biz_code: 0, biz_data: unassigned } }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { biz_code: 0, biz_data: empty } }))
  expect(await (await request('?unassigned=1')).json()).toEqual(unassigned)
  expect(await (await request('?session_id=case:1')).json()).toEqual(empty)
})

it('rejects website-supplied display metadata at the Host boundary', async () => {
  const { request } = await mount({
    ...snapshot, local_tasks: [['case:1', 'spoof']],
    sessions: [{ ...session, taskLabel: 'spoof', title: 'spoof' }], orders: [{ ...order, task_label: 'spoof' }],
  })
  expect(await (await request()).json()).toEqual(snapshot)
  const result = await getUsageSummary({})
  expect(result.sessions[0]).not.toHaveProperty('taskLabel')
  expect(result.orders[0]).not.toHaveProperty('taskLabel')
})

it('keeps the receipt usable with missing, malformed, invalid UTF-8, oversized and unsafe label files', async () => {
  const { path, request } = await mount()
  expect(await (await request()).json()).toEqual(snapshot)
  for (const body of [
    '', '{', 'null', '{"version":2,"labels":{"case:1":"v2"}}', '{"version":1,"labels":[]}',
    file({ 'case:1': 'valid' }) + ' '.repeat(128 * 1024),
    Buffer.concat([Buffer.from('{"version":1,"labels":{"case:1":"'), Buffer.from([0xff]), Buffer.from('"}}')]),
    ...[null, 1, {}, ' ', 'x'.repeat(97), 'bad\ntext', 'bad\u202etext'].map(name => file({ 'case:1': name })),
  ]) {
    await writeFile(path, body)
    expect(await (await request()).json()).toEqual(snapshot)
  }
  vi.stubEnv('DSH_HOME', undefined)
  expect(await (await request()).json()).toEqual(snapshot)
})

it.skipIf(process.platform === 'win32')('does not follow links to other files', async () => {
  const { path, request } = await mount()
  await writeFile(path + '.other', file({ 'case:1': 'private' }))
  await symlink(path + '.other', path)
  expect(await (await request()).json()).toEqual(snapshot)
})
