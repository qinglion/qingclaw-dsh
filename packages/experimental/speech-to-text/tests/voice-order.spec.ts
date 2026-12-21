/** Load the distributed voice configuration without starting the native worker or contacting a service. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { boot, composeEntries, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import SpeechToText from '../src/index.ts'
import type { SpeechProviderId } from '../src/types.ts'

const patch = fileURLToPath(new URL('../../voice-input-bundle/cordis.patch.yml', import.meta.url))
const local = 'sensevoice-local' as SpeechProviderId
const cloud = 'deepseek-asr' as SpeechProviderId
const distribution = '@deepseek-ai/dsh-qingclaw-bundle'

it.each([
  { bundles: [distribution], preference: 'auto', order: undefined, expected: local },
  { bundles: [distribution], preference: 'auto', order: [cloud, local], expected: local },
  { bundles: [distribution], preference: 'auto', order: [cloud, 'custom', local], expected: cloud },
  { bundles: [distribution], preference: cloud, order: [cloud, local], expected: cloud },
  { bundles: [distribution], preference: local, order: [cloud, local], expected: local },
  { bundles: ['@deepseek-ai/dsh-web-app'], preference: 'auto', order: undefined, expected: cloud },
  { bundles: ['@deepseek-ai/dsh-web-app'], preference: 'auto', order: [cloud, local], expected: cloud },
])('selects $expected in $bundles with preference $preference and order $order', async ({ bundles, preference, order, expected }) => {
  const dir = mkdtempSync(join(tmpdir(), 'qc-speech-order-'))
  const overlays = loadOverlayPatches('test', patch)
  const row = composeEntries([overlays]).find(r => r.id === 'speech-to-text')!
  const base = join(dir, 'cordis.yml')
  writeFileSync(base, '[]\n')
  const name = 'desktop'
  const ctx = await boot('test', base, [
    { insert: [{ ...row, name: 'cordis:speech' }] },
    ...(!order ? [] : [{ id: 'speech-to-text', config: { defaultProvider: preference, autoOrder: order, language: 'zh' } }]),
  ], (root) => {
    root.provide('profileContext', {
      name, startedBundles: bundles, dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor: join(dir, 'package.json'),
      cwd: dir, home: dir, overlayPaths: [], telemetryDisabledEnv: undefined,
    })
    root.loader.builtins.speech = SpeechToText
  })
  try {
    const speech = ctx.get('speechToText')!
    speech.register({ info: { id: cloud, name: 'Cloud', location: 'cloud', languages: ['auto', 'zh'] },
      transcribe: async () => { throw new Error('unexpected cloud call') } })
    let prepared = false
    const remove = speech.register({ info: { id: local, name: 'Installed', location: 'host-local', languages: ['auto', 'zh'] },
      preparation: {
        snapshot: () => ({ phase: prepared ? 'standby' : 'unprepared' }), subscribe: () => () => {},
        prepare: () => { throw new Error('unexpected download') }, cancel: async () => {},
      },
      transcribe: async () => { throw new Error('unexpected inference') } })
    expect(speech.snapshot().selection.providerId).toBe(preference === local ? local : cloud)
    prepared = true
    expect(speech.snapshot().selection.providerId).toBe(expected)
    expect(speech.snapshot().selection.language).toBe(order ? 'zh' : 'auto')
    await remove()
    expect(speech.snapshot().selection.providerId).toBe(preference === local ? local : cloud)
  } finally {
    try { await ctx.fiber.dispose() } finally { rmSync(dir, { recursive: true, force: true }) }
  }
})
