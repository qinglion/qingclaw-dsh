import { SHIPPED_LOCALE_IDS } from '../../../scripts/shipped-locales.ts'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
/** Per-language installer resources feed both the packaging language list and the NSIS compiler. */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { expect, it, onTestFinished } from 'vitest'
import { readInstallerLocales, renderInstallerStrings } from '../scripts/installer-locales.mjs'

function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-installer-locales-'))
  onTestFinished(() => { rmSync(directory, { recursive: true, force: true }) })
  for (const id of ['en_US', 'zh_CN', 'ja_JP', 'es_ES', 'fr_FR', 'de_DE', 'ru_RU', 'pt_BR']) {
    writeFileSync(join(directory, `${id}.json`), readFileSync(new URL(`../installer/locales/${id}.json`, import.meta.url)))
  }
  return directory
}

it('generates Japanese NSIS strings from the same files that select packaged languages', () => {
  const locales = readInstallerLocales()
  expect(locales.map(locale => locale.id)).toEqual(['en_US', 'de_DE', 'es_ES', 'fr_FR', 'ja_JP', 'pt_BR', 'ru_RU', 'zh_CN'])
  const source = renderInstallerStrings(locales)
  expect(source).toContain('LangString INSTALLER_INSTALL ${LANG_JAPANESE} "今すぐインストール"')
  expect(source).toContain('LangString INSTALLER_NATIVE_PROGRESS ${LANG_JAPANESE} "インストールを準備しています… %d%%"')
  expect(source).toContain('!ifdef LANG_JAPANESE\n')
  expect(source.match(/^LangString INSTALLER_HELPER_BUSY /gmu)).toHaveLength(8)
  expect(source.match(/^LangString /gmu)).toHaveLength(locales.reduce((count, locale) => count + Object.keys(locale.strings).length, 0))
  const japanese = locales.filter(locale => locale.id === 'ja_JP')
  expect(renderInstallerStrings(japanese)).not.toContain('${LANG_ENGLISH}')
})

it('shows only installation and launch messages in the restart banner', () => {
  const phases = ['INSTALLER_UPDATE_WAIT', 'INSTALLER_UPDATE_STARTING']
  const locales = readInstallerLocales()
  const source = renderInstallerStrings(locales)
  for (const key of phases) {
    expect(source.match(new RegExp(`^LangString ${key} `, 'gmu'))).toHaveLength(locales.length)
  }
  for (const locale of locales) {
    const keys = Object.keys(locale.strings).filter(key => key.startsWith('INSTALLER_UPDATE_'))
    expect(new Set(keys), locale.id).toEqual(new Set(phases))
    const messages = phases.map(key => locale.strings[key])
    expect(new Set(messages).size, locale.id).toBe(phases.length)
    for (const message of messages) expect(message, locale.id).not.toMatch(/[|%\r\n]/u)
  }
  expect(locales.find(locale => locale.id === 'zh_CN')?.strings).toMatchObject({
    INSTALLER_UPDATE_WAIT: '正在安装更新…',
    INSTALLER_UPDATE_STARTING: '更新已安装，正在启动新版…',
  })
})

function brandedDesktop(): string {
  const root = mkdtempSync(join(tmpdir(), 'qingclaw-installer-brand-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const repository = fileURLToPath(new URL('../../..', import.meta.url))
  for (const path of ['scripts/qingclaw/brand-assets.mjs', 'assets/branding', 'apps/desktop/installer/locales']) {
    cpSync(join(repository, path), join(root, path), { recursive: true })
  }
  for (const path of ['resources', 'renderer/assets', 'installer/assets']) {
    mkdirSync(join(root, 'apps/desktop', path), { recursive: true })
  }
  const script = join(root, 'scripts/qingclaw/brand-assets.mjs')
  execFileSync(process.execPath, [script])
  execFileSync(process.execPath, [script, '--check'])
  return join(root, 'apps/desktop')
}

it('insets the packaged macOS tile while keeping the full-size Windows and generic icons', async () => {
  const resources = join(brandedDesktop(), 'resources')
  const tile = readFileSync(new URL('../../../assets/branding/desktop/icon-tile.png', import.meta.url))
  for (const file of ['icon.png', 'icon-windows.png']) {
    expect(readFileSync(join(resources, file)).equals(tile), file).toBe(true)
  }
  const icon = sharp(join(resources, 'icon-macos.png'))
  expect(await icon.metadata()).toMatchObject({ width: 1024, height: 1024, hasAlpha: true })
  const { info } = await icon.trim({ threshold: 1 }).toBuffer({ resolveWithObject: true })
  expect(info).toMatchObject({ width: 824, height: 824, trimOffsetLeft: -100, trimOffsetTop: -100 })
})

it('uses the QingClaw product name in every packaged installer locale', () => {
  for (const locale of readInstallerLocales(join(brandedDesktop(), 'installer/locales'))) {
    const productName = locale.id === 'zh_CN' ? '青狮龙虾' : 'QingClaw'
    expect(locale.strings.INSTALLER_LAUNCH_FAILED, locale.id).toContain(productName)
    expect(locale.strings.INSTALLER_RUNNING, locale.id).toContain(productName)
    expect(locale.strings.INSTALLER_PATH_OWNERSHIP, locale.id).toContain(productName)
    expect(Object.values(locale.strings).join('\n'), locale.id).not.toContain('DeepSeek Harness')
  }
})

it.each(['en_US', 'zh_CN', 'ja_JP', 'es_ES', 'fr_FR', 'de_DE', 'ru_RU', 'pt_BR'])('rejects a missing %s configuration', (id) => {
  const directory = fixture()
  rmSync(join(directory, `${id}.json`))
  expect(() => readInstallerLocales(directory)).toThrow(`missing ${id}.json`)
})

it.each([
  ['missing key', (resource: ReturnType<typeof readInstallerLocales>[number]) => { delete resource.strings.INSTALLER_INSTALL }, 'keys differ'],
  ['extra key', (resource: ReturnType<typeof readInstallerLocales>[number]) => { resource.strings.INSTALLER_EXTRA = 'extra' }, 'keys differ'],
  ['empty text', (resource: ReturnType<typeof readInstallerLocales>[number]) => { resource.strings.INSTALLER_INSTALL = '' }, 'nonempty text'],
  ['changed placeholder', (resource: ReturnType<typeof readInstallerLocales>[number]) => { resource.strings.INSTALLER_NATIVE_PROGRESS = '%s%%' }, 'format placeholders'],
  ['missing percent escape', (resource: ReturnType<typeof readInstallerLocales>[number]) => { resource.strings.INSTALLER_NATIVE_PROGRESS = '%d%' }, 'format placeholders'],
  ['extra format specifier', (resource: ReturnType<typeof readInstallerLocales>[number]) => { resource.strings.INSTALLER_NATIVE_PROGRESS = '%d%% %q' }, 'format placeholders'],
  ['translated command', (resource: ReturnType<typeof readInstallerLocales>[number]) => { resource.strings.INSTALLER_THEME_ERROR = 'Use /THEME=claro.' }, 'format placeholders'],
  ['duplicate language', (resource: ReturnType<typeof readInstallerLocales>[number]) => { resource.nsisLanguage = 'ENGLISH' }, 'duplicate NSIS language'],
  ['invisible character', (resource: ReturnType<typeof readInstallerLocales>[number]) => { resource.strings.INSTALLER_INSTALL = 'Install\u200b' }, 'invisible'],
  ['byte-order mark', (resource: ReturnType<typeof readInstallerLocales>[number]) => { resource.strings.INSTALLER_INSTALL = 'Install\ufeff' }, 'invisible'],
  ['invalid compiler token', (resource: ReturnType<typeof readInstallerLocales>[number]) => { resource.nsisLanguage = 'JA\n!error' }, 'invalid NSIS language'],
])('rejects %s', (_name, mutate, diagnostic) => {
  const directory = fixture()
  const resource = readInstallerLocales(directory).find(locale => locale.id === 'ja_JP')!
  mutate(resource)
  writeFileSync(join(directory, 'ja_JP.json'), JSON.stringify(resource))
  expect(() => readInstallerLocales(directory)).toThrow(diagnostic)
})

it('escapes literal NSIS syntax without changing translated text', () => {
  const locale = readInstallerLocales()[0]!
  expect(renderInstallerStrings([{ ...locale, strings: { INSTALLER_INSTALL: '"$name"\nnext\rline' } }]))
    .toContain('"$\\"$$name$\\"$\\nnext$\\rline"')
})

it('uses the real electron-builder language identifiers and English fallback', () => {
  const require = createRequire(import.meta.url)
  const { LangConfigurator, createAddLangsMacro } = require('app-builder-lib/out/targets/nsis/nsisLang.js') as {
    LangConfigurator: new (options: { installerLanguages: string[] }) => object
    createAddLangsMacro: (generator: { macro: (name: string, lines: string[]) => void }, languages: object) => void
  }
  const locales = readInstallerLocales()
  expect(locales[0]?.id).toBe('en_US')
  expect(locales.map(locale => locale.id.split('_')[0]).sort()).toEqual([...SHIPPED_LOCALE_IDS].sort())
  createAddLangsMacro({ macro: (_name, lines) => {
    expect(lines.map(line => /MUI_LANGUAGE "([^" ]+)"/u.exec(line)?.[1]?.toUpperCase()))
      .toEqual(locales.map(locale => locale.nsisLanguage))
  } }, new LangConfigurator({ installerLanguages: locales.map(locale => locale.id) }))
})
