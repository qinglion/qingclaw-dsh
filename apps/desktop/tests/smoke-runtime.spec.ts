/** Packaged runtime HTTP authentication and Office skill probe results. */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { ServerResponse } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as DesktopAuthentication from '@deepseek-ai/dsh-host-authentication-desktop'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { assertOfficeSkillsLoadable, isStalledOfficeRuntime, OFFICE_OPERATIONS_TIMEOUT_MS, smokeDesktopRuntime } from '../scripts/smoke-runtime.ts'
import { runtimeFixture } from './runtime-fixture.ts'

const boundary = vi.hoisted(() => ({
  start: vi.fn<() => Promise<{ url: string; injections: []; authenticationCookie: string }>>(),
  stop: vi.fn(async () => {}),
  run: vi.fn<(_executable: string, _args: string[], _options: { cwd?: string }) => Promise<{ stdout: string; stderr: string }>>(),
}))
vi.mock('../src/host-process.ts', () => ({
  DesktopHostProcess: class {
    start = boundary.start
    stop = boundary.stop
  },
}))
vi.mock('node:child_process', async (importOriginal) => {
  const { promisify } = await import('node:util')
  return { ...await importOriginal<typeof import('node:child_process')>(),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: boundary.run }) }
})
afterEach(() => {
  boundary.start.mockReset()
  boundary.stop.mockClear()
  boundary.run.mockReset()
  vi.restoreAllMocks()
})

const loadedSkills = [
  { name: 'office', bytes: 1317 },
]

/** One probe the packaged runtime made against the fixture Host. */
interface SmokeProbe {
  readonly path: string | undefined
  readonly cookie: string | undefined
}

/** What one complete packaged smoke run observed. */
interface SmokeRun {
  readonly requests: SmokeProbe[]
  readonly cookie: string
  readonly smokeHome: string | undefined
}

/**
 * Run the packaged smoke against an in-process Host serving the fixture routes.
 * @param operations - writes one Office operations response instead of the default body; true means it answered.
 * @returns the probe paths and Cookies the smoke used, with its scratch home.
 */
async function runSmoke(
  operations?: (path: string, response: ServerResponse) => boolean,
): Promise<SmokeRun> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-smoke-auth-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    if (!isAbsolute(root) || dirname(root) !== resolve(tmpdir()) || !basename(root).startsWith('dsh-smoke-auth-')) {
      throw new Error(`refusing unexpected fixture cleanup path: ${root}`)
    }
    await rm(root, { recursive: true, force: true })
  })
  const runtime = runtimeFixture(join(root, 'payload'))
  const resources = join(root, 'runtime')
  const primary = join(resources, 'primary-runtime')
  mkdirSync(primary, { recursive: true })
  writeFileSync(join(primary, 'runtime.json'), JSON.stringify({
    desktopVersion: '1.0.0', platform: process.platform, arch: process.arch,
    python: '3.12.0', pythonPackages: {},
  }))
  const secret = Buffer.alloc(32, 7).toString('base64url')
  const cookie = `dsh-desktop-session=${secret}`
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 }).await()
  await ctx.plugin(Connection).await()
  await ctx.plugin(DesktopAuthentication, { readSecret: () => secret }).await()
  const requests: SmokeProbe[] = []
  ctx.on('webserver/request', async (request, _response, next) => {
    requests.push({ path: request.url, cookie: request.headers.cookie })
    await next()
  })
  ctx.effect(() => ctx.webServer.registerFallback({
    handler(request, response) {
      const path = request.url
      if (path === '/') response.end('<html>packaged fixture</html>')
      else if (path === '/desktop-smoke') response.end('plugin route ready')
      else if (path === '/desktop-smoke-install') response.end('{}')
      else if (path === '/desktop-smoke-installed') response.end('installed plugin ready')
      else if (path === '/desktop-smoke-skills') response.end(JSON.stringify(loadedSkills))
      else if (path?.startsWith('/desktop-smoke-office/')) response.end('%PDF-1.7\nfixture\n%%EOF')
      else if (path?.startsWith('/desktop-smoke-office-operations/')) {
        if (operations?.(path, response) === true) return
        response.end(JSON.stringify({
          images: ['89504e470d0a1a0a'], converted: '504b0304', recalculated: path.endsWith('/xlsx') ? '504b0304' : null,
        }))
      }
      else response.writeHead(404).end()
    },
  }))
  boundary.start.mockResolvedValue({ url: ctx.webServer.getOrigin(), injections: [], authenticationCookie: cookie })
  let smokeHome: string | undefined
  // Only package-manager and Office subprocess work is substituted; HTTP admission is real.
  boundary.run.mockImplementation(async (_executable, args, options) => {
    if (options.cwd === undefined) {
      const home = args.at(-1)!
      for (const extension of ['docx', 'xlsx', 'pptx']) writeFileSync(join(home, `input.${extension}`), 'fixture')
    } else {
      const home = options.cwd
      smokeHome = home
      const installed = join(home, 'profiles', 'desktop', 'node_modules', 'desktop-installed-smoke-plugin')
      if (args.includes('add')) cpSync(join(home, 'desktop-installed-smoke-plugin'), installed, { recursive: true })
      else {
        if (!args.includes('remove') || !isAbsolute(home) || dirname(home) !== resolve(tmpdir())
          || !basename(home).startsWith('dsh-desktop-smoke-')) throw new Error('unexpected package-manager fixture operation')
        expect(readFileSync(join(installed, 'index.js'), 'utf8')).toContain('installed plugin ready')
        rmSync(installed, { recursive: true })
      }
    }
    return { stdout: '', stderr: '' }
  })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await smokeDesktopRuntime(join(root, 'payload'), process.execPath, runtime, {}, resources)
  return { requests, cookie, smokeHome }
}

it('uses the private readiness Cookie for every packaged runtime HTTP probe', async () => {
  const { requests, cookie, smokeHome } = await runSmoke()
  expect(requests.map(request => request.path)).toEqual([
    '/', '/desktop-smoke', '/desktop-smoke-install', '/desktop-smoke-installed', '/desktop-smoke-skills',
    '/desktop-smoke-office/docx', '/desktop-smoke-office/xlsx', '/desktop-smoke-office/pptx',
    '/desktop-smoke-office-operations/docx', '/desktop-smoke-office-operations/xlsx', '/desktop-smoke-office-operations/pptx',
  ])
  expect(requests.every(request => request.cookie === cookie)).toBe(true)
  expect(boundary.stop).toHaveBeenCalledOnce()
  expect(smokeHome).toBeDefined()
  expect(existsSync(smokeHome!)).toBe(false)
})

it('reboots the packaged runtime once when the Office kit stalls', async () => {
  // The first Host's operations probe aborts at its own deadline, exactly as a
  // signed Intel build stalls; the retry must come from a fresh Host.
  const realTimeout = AbortSignal.timeout.bind(AbortSignal)
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds: number) =>
    milliseconds === OFFICE_OPERATIONS_TIMEOUT_MS && boundary.start.mock.calls.length === 1
      ? AbortSignal.abort()
      : realTimeout(milliseconds))
  const { smokeHome } = await runSmoke()
  expect(boundary.start).toHaveBeenCalledTimes(2)
  expect(boundary.stop).toHaveBeenCalledTimes(2)
  expect(existsSync(smokeHome!)).toBe(false)
})

it('fails without a retry when the Office kit answers with a wrong result', async () => {
  await expect(runSmoke((_path, response) => {
    response.end(JSON.stringify({ images: [], converted: '504b0304', recalculated: null }))
    return true
  })).rejects.toThrow('desktop runtime: invalid docx Office operation output')
  expect(boundary.start).toHaveBeenCalledOnce()
})

describe('isStalledOfficeRuntime', () => {
  it('recognizes a stalled round trip and rejects a wrong answer', () => {
    expect(isStalledOfficeRuntime(new Error('desktop runtime: docx Office operations did not answer within 360s: The operation was aborted due to timeout'))).toBe(true)
    expect(isStalledOfficeRuntime(new Error('desktop runtime: docx Office operations did not answer within 360s: This operation was aborted'))).toBe(true)
    expect(isStalledOfficeRuntime(new Error('desktop runtime: invalid docx Office operation output: {}'))).toBe(false)
    expect(isStalledOfficeRuntime('docx conversion failed: timed out')).toBe(false)
  })
})

describe('assertOfficeSkillsLoadable', () => {
  it('accepts the office skill with a nonempty body and no path', () => {
    expect(() => { assertOfficeSkillsLoadable(loadedSkills) }).not.toThrow()
  })

  it('rejects an empty office skill and reports every result', () => {
    const results = [...loadedSkills.map(skill => ({ ...skill, bytes: 0 })), { name: 'other', bytes: 10 }]
    expect(() => { assertOfficeSkillsLoadable(results) }).toThrow(
      `desktop runtime: packaged Office skills are not loadable: ${JSON.stringify(results)}`,
    )
  })

  it('rejects results missing the office skill', () => {
    const results = [{ name: 'office-docx', bytes: 4543 }]
    expect(() => { assertOfficeSkillsLoadable(results) }).toThrow(
      `desktop runtime: packaged Office skills are not loadable: ${JSON.stringify(results)}`,
    )
  })

  it('ignores empty results for skills other than office', () => {
    expect(() => { assertOfficeSkillsLoadable([...loadedSkills, { name: 'other', bytes: 0 }]) }).not.toThrow()
  })
})
