/** Check the fork's Remote calls against the Host descriptors produced by this build. */
import { globSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { InvocationDescriptor, TypertRemoteInfo } from '../../packages/typert/protocol/src/types.ts'
import {
  mobileChatMethods, mobileChatRpc, mobileSessionFollow, mobileWorkspaceFollow,
} from '../../apps/desktop/src/mobile/mobile-chat-adapter.ts'
import { collectRemoteCalls } from './remote-calls.ts'

type Method = InvocationDescriptor & Partial<Pick<TypertRemoteInfo['methods'][string], 'input'>>
const root = resolve(import.meta.dirname, '../..')

async function hostMethods(): Promise<Map<string, Method>> {
  const methods = new Map<string, Method>()
  for (const file of globSync('packages/*/*/package.json', { cwd: root })) {
    const manifest = JSON.parse(readFileSync(resolve(root, file), 'utf8')) as { exports?: Record<string, unknown> }
    if (!manifest.exports?.['./typert']) continue
    const artifact = resolve(root, dirname(file), 'lib/typert.host.js')
    const { TYPERT } = await import(pathToFileURL(artifact).href) as { TYPERT: { invocations: readonly Method[] } }
    for (const descriptor of TYPERT.invocations) {
      const name = `${descriptor.namespace}/${descriptor.method}`
      if (methods.has(name)) throw new Error(`Ambiguous Host method ${name} in ${file}`)
      methods.set(name, descriptor)
    }
  }
  if (!methods.size) throw new Error('No Host methods found. Build the workspace before checking QingClaw.')
  return methods
}

const sessionId = 'phone-session'
const workspaceId = 'phone-workspace'
const samples = new Map<string, object>([
  ['workspace.list', {}],
  ['session.list', {}],
  ['session.create', { workspaceId }],
  ['session.models', { sessionId }],
  ['session.selectModel', { sessionId, provider: 'provider', model: 'model', reasoningEffort: 'high' }],
  ['session.history', { sessionId, maxMessages: 100 }],
  ['session.prompt', { sessionId, mode: 'steer', content: [{ type: 'text', text: 'Hello' }], clientTimeZone: 'Asia/Shanghai' }],
  ['session.cancel', { sessionId }],
  ['agentPreset.list', {}],
  ['agentPreset.select', { sessionId, agentPreset: 'standard' }],
])

async function checkMobile(methods: ReadonlyMap<string, Method>): Promise<void> {
  function check(endpoint: string, args: object, mode: 'unary' | 'stream'): void {
    const method = methods.get(endpoint)
    if (!method?.input || method.invocation.kind !== 'direct' || (method.mode ?? 'unary') !== mode) {
      throw new Error(`Mobile requires a direct ${mode} Host method at ${endpoint}`)
    }
    try {
      method.input({ strict: true }).create().parse(args)
    } catch (cause) {
      throw new Error(`${endpoint} rejected mobile arguments: ${String(cause)}`, { cause })
    }
  }

  for (const request of [mobileWorkspaceFollow, mobileSessionFollow(sessionId)]) {
    check(request.endpoint, request.payload.args, 'stream')
  }
  for (const method of mobileChatMethods) {
    const payload = samples.get(method)
    if (!payload) throw new Error(`Add a compatibility sample for ${method}`)
    const result = await mobileChatRpc(method, payload, { items: [] }, (endpoint, args) => {
      check(endpoint, args, 'unary')
      // History reads use two Host calls and need a page before the adapter can return.
      return Promise.resolve({ ok: true, value: { records: [] } })
    })
    if (!result.ok) throw new Error(`${method}: ${result.error}`)
  }
}

const calls = collectRemoteCalls(root)
const methods = await hostMethods()
const missing = calls.filter(call => !methods.has(call.endpoint))
if (missing.length) {
  throw new Error(missing.map(call => `${call.file}:${call.line} missing Host method ${call.endpoint}`).join('\n'))
}
await checkMobile(methods)
console.log(`QingClaw: checked ${new Set(calls.map(call => call.endpoint)).size} Host methods, ${mobileChatMethods.size} mobile operations and both follow streams.`)
