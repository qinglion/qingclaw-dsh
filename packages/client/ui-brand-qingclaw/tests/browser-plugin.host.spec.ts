import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished } from 'vitest'
import type { IndexInjection, WebServer } from '@deepseek-ai/dsh-host-webserver'
import { apply as hostApply } from '../src/index.ts'

/** Page-scope stand-in for the served document peer. */
const PAGE_PEER = { principal: { kind: 'owner' } } as Parameters<WebServer['renderIndex']>[1]

it('publishes the configured QingClaw splash through the web server', () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  hostApply(ctx, { minVisibleMs: 1500, timeoutMs: 30_000 })
  const table: IndexInjection[] = []
  ctx.emit('webserver/index-inject', table, PAGE_PEER)
  expect(table.map(row => row.kind)).toEqual(['style', 'script'])
  expect(JSON.stringify(table[1])).toContain('var MIN_MS = 1500')
  expect(JSON.stringify(table[1])).toContain('var TIMEOUT_MS = 30000')
})
