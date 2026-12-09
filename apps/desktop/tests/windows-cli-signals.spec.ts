/** Real console events reach asynchronous JavaScript shutdown in Electron Node mode. */

import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, type WriteStream } from 'node:fs'
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { finished } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import ts from 'typescript'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { prepareDesktopCli } from '../scripts/prepare-cli.ts'

const execute = promisify(execFile)
const require = createRequire(import.meta.url)
let root: string | undefined
let probe: string
let electron: string
let entry: string
let command: string
let comSpec: string

describe.skipIf(process.platform !== 'win32')('Windows Electron console signals', () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-cli-console-'))
    electron = require('electron') as string
    const programFiles = process.env['ProgramFiles(x86)']
    if (programFiles === undefined || process.env.ComSpec === undefined) throw new Error('Windows compiler environment is unavailable')
    comSpec = process.env.ComSpec
    const vswhere = join(programFiles, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
    const vs = (await execute(vswhere, ['-latest', '-products', '*', '-requires',
      'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { windowsHide: true })).stdout.trim()
    const quote = (value: string) => '"' + value.replaceAll('%', '%%') + '"'
    probe = join(root, 'console-probe.exe')
    const compile = join(root, 'compile.cmd')
    await writeFile(compile, ['@echo off', 'call ' + quote(join(vs, 'VC/Auxiliary/Build/vcvars64.bat')) + ' >nul',
      'if errorlevel 1 exit /b %errorlevel%',
      'cl /nologo /std:c++17 /EHsc /MT /W4 /WX ' + quote(join(import.meta.dirname, 'fixtures/cli-console-probe.cpp'))
        + ' /Fo' + quote(join(root, 'console.obj')) + ' /Fe' + quote(probe), '',
    ].join('\r\n'))
    await execute(process.env.ComSpec, ['/d', '/v:off', '/c', compile], { windowsHide: true })
    // Only TypeScript is erased; the child has no source-loader hook that could change signal handling.
    const source = await readFile(new URL('../../desktop-host/src/windows-cli-signals.ts', import.meta.url), 'utf8')
    const code = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText
      .replace(/(['"])koffi\1/u, JSON.stringify(pathToFileURL(require.resolve('koffi')).href))
    await writeFile(join(root, 'signals.mjs'), code)
    entry = join(root, 'entry.mjs')
    await writeFile(entry, [
      "import { writeFileSync } from 'node:fs'",
      "import { writeFile } from 'node:fs/promises'",
      "import { installWindowsCliSignals } from './signals.mjs'",
      'await installWindowsCliSignals()',
      'const [marker, ready] = process.argv.slice(2)',
      "for (const [signal, code] of [['SIGINT',130],['SIGBREAK',131]]) process.on(signal, async () => {",
      '  await new Promise(resolve => setTimeout(resolve, 250))',
      '  await writeFile(marker, signal); process.exit(code)',
      '})',
      "writeFileSync(ready, 'ready')",
      'setInterval(() => {}, 1000)', '',
    ].join('\n'))
    // Use the shipped .cmd and the real GUI-subsystem Electron executable in the installed layout.
    const app = join(root, 'QingClaw 中文')
    await cp(dirname(electron), app, { recursive: true })
    await rename(join(app, basename(electron)), join(app, '青狮龙虾.exe'))
    const resources = join(app, 'resources')
    const support = join(resources, 'runtime')
    const cli = join(support, 'cli')
    prepareDesktopCli(cli, 'win32')
    command = join(cli, 'bin', 'qingclaw.cmd')
    if (process.env.QC_COMPARE_LAUNCHER === 'original') await writeFile(command, Buffer.from('QGVjaG8gb2ZmDQpzZXRsb2NhbCBEaXNhYmxlRGVsYXllZEV4cGFuc2lvbg0Kc2V0ICJFTEVDVFJPTl9SVU5fQVNfTk9ERT0xIg0KIiV+ZHAwLi5cLi5cLi5cLi5c6Z2S54uu6b6Z6Jm+LmV4ZSIgLS1leHBvc2UtaW50ZXJuYWxzICIlfmRwMC4uXC4uXC4uXGFwcC5hc2FyXGRzaFxub2RlX21vZHVsZXNcQGRlZXBzZWVrLWFpXGRzaC1kZXNrdG9wLWhvc3RcbGliXGNsaS5qcyIgJSoNCmV4aXQgL2IgJWVycm9ybGV2ZWwlDQo=', 'base64'))
    const nodeBin = join(support, 'primary-runtime', 'dependencies', 'node', 'bin')
    await mkdir(nodeBin, { recursive: true })
    await copyFile(process.execPath, join(nodeBin, 'node.exe'))
    const payload = join(root, 'payload')
    const archiveEntry = join(payload, 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')
    await mkdir(dirname(archiveEntry), { recursive: true })
    await writeFile(archiveEntry, `void import(${JSON.stringify(pathToFileURL(entry).href)})\n`)
    const builderRequire = createRequire(require.resolve('app-builder-lib/package.json'))
    const { createPackageWithOptions } = builderRequire('@electron/asar') as {
      createPackageWithOptions: (source: string, destination: string, options: object) => Promise<WriteStream>
    }
    await finished(await createPackageWithOptions(payload, join(resources, 'app.asar'), {}))
  }, 60_000)

  afterAll(async () => {
    if (root === undefined) return
    await chmod(root, 0o700)
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  it.each([
    ['SIGINT', '0', 'electron'],
    ['SIGBREAK', '1', 'electron'],
    ['SIGINT', '0', 'qingclaw.cmd'],
    ['SIGBREAK', '1', 'qingclaw.cmd'],
  ] as const)('delivers %s (event %s) and waits for asynchronous shutdown through %s', async (signal, event, via) => {
    if (root === undefined) throw new Error('Console fixture is not prepared')
    const path = join(root, signal + '-' + via)
    const marker = path + '.txt'
    const ready = path + '.ready'
    const report = path + '.report'
    const launch = via === 'electron' ? [electron, entry] : [comSpec, command]
    let failure: unknown
    try { await execute(probe, [...launch, marker, ready, report, event, via], { windowsHide: true }) }
    catch (error) { failure = error }
    const observed = existsSync(report) ? await readFile(report, 'utf8') : 'Console probe exited before reporting.'
    expect(failure, observed).toBeUndefined()
    expect(await readFile(marker, 'utf8')).toBe(signal)
  })
})
