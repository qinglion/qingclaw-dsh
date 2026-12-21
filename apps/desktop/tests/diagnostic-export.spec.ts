import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { ClientDiagnostics } from '../src/client-diagnostics.ts'
import { DiagnosticExport } from '../src/diagnostic-export.ts'
import { resolveDesktopLocale } from '../src/locale.ts'

const native = vi.hoisted(() => ({
  showMessageBox: vi.fn<(options: Electron.MessageBoxOptions) => Promise<{ response: number }>>(),
  showSaveDialog: vi.fn<() => Promise<{ canceled: boolean; filePath?: string }>>(),
  showItemInFolder: vi.fn(), writeText: vi.fn(),
}))
vi.mock('electron', () => ({ dialog: native, shell: native, clipboard: native }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, writeFile: vi.fn(actual.writeFile) }
})
const locale = resolveDesktopLocale('zh-CN')
const m = locale.messages
beforeEach(() => { vi.clearAllMocks() })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'qc-export-'))
  const path = join(root, 'report.txt')
  const diagnostics = new ClientDiagnostics(root, '1.0.0')
  const update = diagnostics.start('update', '1.2.0')
  diagnostics.record(update, { phase: 'verify', outcome: 'failed', error: Object.assign(new Error('private user'), { code: 'EPERM' }) })
  const plugin = diagnostics.start('plugin')
  diagnostics.record(plugin, { phase: 'install', outcome: 'failed' })
  const startup = diagnostics.start('startup')
  diagnostics.record(startup, { phase: 'ready', outcome: 'succeeded' })
  await diagnostics.flush()
  onTestFinished(async () => {
    await diagnostics.flush()
    await rm(root, { recursive: true, force: true })
  })
  const picker = new DiagnosticExport(diagnostics, () => locale, '1.0.0')
  return { root, path, picker, update, plugin, startup }
}

it('previews only the bound attempt and reveals its local UTF-8 file, with no implicit copy', async () => {
  const { picker, update, path, plugin } = await fixture()
  native.showMessageBox.mockResolvedValueOnce({ response: 0 })
  native.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: path })
  await Promise.all([picker.open(undefined, update), picker.open(undefined, update)])
  expect(native.showMessageBox).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    buttons: [m.diagnosticSave, m.cancel],
  }))
  expect(native.showMessageBox.mock.calls[0]?.[0].detail).toContain(m.diagnosticPrivacy)
  const text = await readFile(path, 'utf8')
  expect(text).toContain(update)
  expect(text).toContain('failurePhase=verify')
  expect(text).not.toContain(plugin)
  expect(text).not.toContain('private user')
  expect(native.showItemInFolder).toHaveBeenCalledExactlyOnceWith(path)
  expect(native.writeText).not.toHaveBeenCalled()
})

it('starts at the latest failure after success and allows a different report to be selected', async () => {
  const { picker, update, plugin, startup, path } = await fixture()
  native.showMessageBox.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 0 })
  native.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: path })
  await picker.open()
  expect(native.showMessageBox).toHaveBeenNthCalledWith(1, expect.objectContaining({
    buttons: [m.diagnosticSave, m.diagnosticNext, m.cancel],
  }))
  expect(native.showMessageBox.mock.calls[0]?.[0].message).toContain(m.diagnosticPlugin)
  const text = await readFile(path, 'utf8')
  expect(text).toContain(update)
  expect(text).not.toContain(plugin)
  expect(text).not.toContain(startup)
})

it('leaves no file when the save dialog is cancelled', async () => {
  const { picker, root, path } = await fixture()
  native.showMessageBox.mockResolvedValueOnce({ response: 0 })
  native.showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: path })
  await picker.open()
  expect(await readdir(root)).toEqual(['client-diagnostics'])
  expect(native.showItemInFolder).not.toHaveBeenCalled()
  expect(native.writeText).not.toHaveBeenCalled()
})

it.each([0, 1])('offers a deliberate copy on disk failure (response %i)', async (response) => {
  const { picker, update, path } = await fixture()
  native.showMessageBox.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response })
  native.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: path })
  vi.mocked(writeFile).mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }))
  await picker.open(undefined, update)
  expect(native.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({ message: m.diagnosticFailed }))
  if (response === 0) expect(native.writeText).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(update))
  else expect(native.writeText).not.toHaveBeenCalled()
  expect(native.showItemInFolder).not.toHaveBeenCalled()
})

it('does not replace a pre-existing file or silently copy another report when an id has expired', async () => {
  const { picker, path, update } = await fixture()
  await writeFile(path, 'unchanged')
  native.showMessageBox.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 })
  native.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: path })
  await picker.open(undefined, update)
  expect(await readFile(path, 'utf8')).toBe('unchanged')
  native.showMessageBox.mockResolvedValueOnce({ response: 0 })
  await picker.open(undefined, 'expired')
  expect(native.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({ message: m.diagnosticEmpty }))
  expect(native.writeText).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('1.0.0'))
  expect(native.writeText).not.toHaveBeenCalledWith(expect.stringContaining(update))
  expect(native.showSaveDialog).toHaveBeenCalledOnce()
})
