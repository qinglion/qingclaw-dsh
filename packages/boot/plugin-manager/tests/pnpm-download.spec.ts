/** Real desktop pnpm, isolated store and loopback tarballs below pnpm's 5 MiB reporting threshold. */
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { initProfile } from '@deepseek-ai/dsh-app-boot'
import { execa } from 'execa'
import { expect, it } from 'vitest'
import { runProfilePnpm } from '../src/operations.ts'
import type { PluginInstallProgress } from '../src/types.ts'

it.each([
  { command: ['add'], known: true },
  { command: ['store', 'add'], known: false },
])('keeps quiet $command alive while archive bytes advance, known length $known', async ({ command, known }) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-pnpm-transfer-'))
  const dir = join(home, 'profile')
  const installAnchor = join(home, 'package.json')
  const samples: PluginInstallProgress['download'][] = []
  const server = createServer()
  try {
    initProfile(dir, [])
    await writeFile(installAnchor, '{}')
    await mkdir(join(home, 'package'))
    await writeFile(join(home, 'package', 'package.json'), '{"name":"transfer-fixture","version":"1.0.0"}')
    await writeFile(join(home, 'package', 'fixture.bin'), randomBytes(64 * 1024))
    await execa('tar', ['-czf', 'fixture.tgz', 'package'], { cwd: home })
    const archive = await readFile(join(home, 'fixture.tgz'))
    server.on('request', (request, response) => {
      if (request.url !== '/fixture.tgz') { response.writeHead(404).end(); return }
      if (known) response.setHeader('Content-Length', archive.length)
      response.setHeader('X-Private', 'not-for-display')
      if (request.method === 'HEAD') { response.end(); return }
      let offset = 0
      const timer = setInterval(() => {
        response.write(archive.subarray(offset, offset + 8192))
        offset += 8192
        if (offset >= archive.length) { clearInterval(timer); response.end() }
      }, 300)
      response.once('close', () => { clearInterval(timer) })
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No loopback port')
    const registry = `http://127.0.0.1:${address.port}/`
    const pnpm = fileURLToPath(new URL('../../../../apps/desktop/node_modules/pnpm/bin/pnpm.mjs', import.meta.url))
    const result = await runProfilePnpm({ dir, installAnchor, cwd: home, home, profile: 'test' },
      [...command, registry + 'fixture.tgz', '--reporter=silent', '--config.fetch-retries=0', '--registry=' + registry], {
        execution: 'service', command: process.execPath, args: ['--expose-internals', pnpm],
        env: { CI: 'true', HOME: home, npm_config_store_dir: join(home, 'store'), NO_PROXY: '127.0.0.1' },
        outputBytes: 8192, idleTimeoutMs: 2000, activateNewBundles: false, onDownload: (sample) => { samples.push(sample) },
      })
    expect(result, JSON.stringify(result)).toMatchObject({ exitCode: 0, output: '' })
    expect(result.timedOut).toBeUndefined()
    expect(samples.length).toBeGreaterThan(3)
    expect(samples.at(-1)).toBeUndefined()
    expect(samples.at(-2)?.receivedBytes).toBe(archive.length)
    expect(samples.at(-2)?.bytesPerSecond).toBeGreaterThan(0)
    for (const sample of samples.slice(0, -1)) {
      expect(sample?.totalBytes).toBe(known ? archive.length : undefined)
      expect(sample?.receivedBytes).toBeGreaterThan(0)
    }
    expect(JSON.stringify(samples)).not.toMatch(/127\.0\.0\.1|fixture|not-for-display/u)
    expect(await readFile(result.logPath, 'utf8')).toBe('')
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    await rm(home, { recursive: true, force: true })
  }
}, 20_000)

it('terminates a stalled transfer despite repeated or malformed messages and keeps their contents out of logs', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-pnpm-idle-'))
  const dir = join(home, 'profile')
  const entry = join(home, 'pnpm.mjs')
  const installAnchor = join(home, 'package.json')
  const samples: PluginInstallProgress['download'][] = []
  try {
    initProfile(dir, [])
    await writeFile(installAnchor, '{}')
    await writeFile(entry, `
      const download = { receivedBytes: 42, totalBytes: 100, bytesPerSecond: 7 }
      process.send({ download })
      const timer = setInterval(() => {
        process.send({ download: { ...download, receivedBytes: 55, token: 'hidden' } })
        process.send({ download: { ...download, receivedBytes: 101 } })
        process.send({ download })
      }, 30)
      setTimeout(() => clearInterval(timer), 2000)
    `)
    const result = await runProfilePnpm({ dir, installAnchor, cwd: home, home, profile: 'test' }, ['store', 'add'], {
      command: process.execPath, args: [entry], execution: 'service', outputBytes: 1024, idleTimeoutMs: 750,
      onDownload: (sample) => { samples.push(sample) },
    })
    expect(result.timedOut).toBe(true)
    expect(samples).toEqual([{ receivedBytes: 42, totalBytes: 100, bytesPerSecond: 7 }, undefined])
    expect(await readFile(result.logPath, 'utf8')).not.toMatch(/hidden|token|receivedBytes/u)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
