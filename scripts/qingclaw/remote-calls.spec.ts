import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { collectRemoteCalls } from './remote-calls.ts'

const mobile = 'apps/desktop/src/mobile/mobile-chat-adapter.ts'
const plugin = 'packages/client/probe/src/client/index.tsx'

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'qingclaw-remote-calls-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  function write(file: string, text: string): void {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  write('apps/desktop/src/account-backend.ts', "call('getState'); send({ endpoint: 'account/watch' })")
  write('apps/desktop/src/welcome-backend.ts', 'invoke({ "method": "describe", args: {}, namespace: "settings" })')
  write(mobile, [
    "// invoke('obsolete/name', {})",
    "invoke('session/modelCatalog', {})",
    "const stream = { endpoint: 'session/follow', payload: { args: {} } }",
    "const internal = { endpoint: '$events' }",
    'invoke(dynamic, {})',
  ].join('\n'))
  write('packages/client/probe/package.json', '{"name":"@qinglion/probe"}')
  write(plugin, [
    "const text = 'ctx.remote.stale.call()'",
    'const panel = <div>{ctx.remote.models.catalog()}</div>',
    'ctx.remote["models"][`catalog`]()',
    "ctx.remoteAccess.whenAccess('account/watch', mount)",
    "ctx.remote.$on('something/changed', listener)",
    "invoke('not/a-host-call')",
  ].join('\n'))
  write('packages/client/probe/tests/sample.ts', 'ctx.remote.test.example()')
  write('packages/client/other/package.json', '{"name":"@other/probe"}')
  write('packages/client/other/src/index.ts', 'ctx.remote.unrelated.example()')
  return root
}

it('locates literal calls, streams and access checks while retaining obsolete names for verification', () => {
  expect(collectRemoteCalls(fixture())).toEqual([
    { endpoint: 'account/getState', file: 'apps/desktop/src/account-backend.ts', line: 1 },
    { endpoint: 'account/watch', file: 'apps/desktop/src/account-backend.ts', line: 1 },
    { endpoint: 'session/modelCatalog', file: mobile, line: 2 },
    { endpoint: 'session/follow', file: mobile, line: 3 },
    { endpoint: 'settings/describe', file: 'apps/desktop/src/welcome-backend.ts', line: 1 },
    { endpoint: 'models/catalog', file: plugin, line: 2 },
    { endpoint: 'models/catalog', file: plugin, line: 3 },
    { endpoint: 'account/watch', file: plugin, line: 4 },
  ])
})

it('rejects an empty scan and a missing source family', () => {
  const root = fixture()
  expect(() => collectRemoteCalls(join(root, 'packages'))).toThrow('No Host method references')
  rmSync(join(root, mobile))
  expect(() => collectRemoteCalls(root)).toThrow('mobile stream')
})

it('includes both mobile streams and workbench operations in the actual checkout', () => {
  const calls = collectRemoteCalls(resolve(import.meta.dirname, '../..'))
  expect(calls.map(call => call.endpoint)).toEqual(expect.arrayContaining([
    'workspace/follow', 'session/follow', 'qingclawWorkbench/getActiveInstalls', 'pluginManager/listBundles',
  ]))
})
