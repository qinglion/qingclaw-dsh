/** Local, user-approved export of one sanitized Desktop operation, independent of session export. */
import { writeFile } from 'node:fs/promises'
import { clipboard, dialog, shell, type BrowserWindow, type MessageBoxOptions, type SaveDialogOptions } from 'electron'
import type { ClientDiagnostics, ClientDiagnosticReport } from './client-diagnostics.ts'
import { formatDesktopMessage, type DesktopLocale } from './locale.ts'

/** A renderer can request the picker but cannot read a report, choose a path or authorize a write. */
export class DiagnosticExport {
  private active: Promise<void> | undefined

  /**
   * @param diagnostics - Main-owned history with no raw logs.
   * @param locale - Current shell locale, including before account sign-in.
   * @param version - Running version for the no-record fallback.
   */
  constructor(
    private readonly diagnostics: Pick<ClientDiagnostics, 'reports'>,
    private readonly locale: () => DesktopLocale,
    private readonly version: string,
  ) {}

  /**
   * @param parent - Owner of the native dialogs, absent during fatal recovery.
   * @param id - Operation tied to this failure. Omit to browse recent failures.
   * @returns When the user has completed or cancelled the flow.
   */
  open(parent?: BrowserWindow, id?: string): Promise<void> {
    this.active ??= this.choose(parent, id).catch(async () => {
      const m = this.locale().messages
      await dialog.showMessageBox({ type: 'error', title: m.diagnosticExport, message: m.diagnosticUnavailable })
        .catch(() => { console.warn('desktop diagnostics: unable to present export error') })
    }).finally(() => { this.active = undefined })
    return this.active
  }

  private async choose(parent?: BrowserWindow, id?: string): Promise<void> {
    const { messages: m, id: language } = this.locale()
    const title = m.diagnosticExport
    const show = (options: MessageBoxOptions) => {
      const prompt = { title, noLink: true, ...options }
      if (parent?.isDestroyed()) return Promise.resolve({ response: -1 })
      return parent ? dialog.showMessageBox(parent, prompt) : dialog.showMessageBox(prompt)
    }
    const reports = (await this.diagnostics.reports()).filter(report => id === undefined ? report.failed : report.id === id)
    if (!reports.length) {
      const detail = formatDesktopMessage(m.aboutVersion, { version: this.version }) + ' · ' + process.platform + ' ' + process.arch
      const result = await show({ message: m.diagnosticEmpty, detail, buttons: [m.copy, m.cancel], cancelId: 1 })
      if (result.response === 0) await clipboard.writeText(detail)
      return
    }
    const labels = {
      update: m.diagnosticUpdate, startup: m.diagnosticStartup, crash: m.diagnosticCrash,
      plugin: m.diagnosticPlugin, ocr: 'OCR', network: m.diagnosticNetwork,
    }
    const buttons = [m.diagnosticSave]
    if (reports.length > 1) buttons.push(m.diagnosticNext)
    buttons.push(m.cancel)
    for (let index = 0; ; index = (index + 1) % reports.length) {
      const report = reports[index]
      if (!report) return
      const date = new Date(report.time).toLocaleString(language)
      const versions = [report.version, report.targetVersion].filter(Boolean).join(' → ')
      const result = await show({
        message: `${labels[report.category]} · ${date} (${index + 1}/${reports.length})`,
        detail: versions + ' · ' + report.phase + '\n\n' + m.diagnosticPrivacy,
        buttons, defaultId: 0, cancelId: buttons.length - 1,
      })
      if (result.response === 0) {
        await this.save(report, show, parent)
        return
      }
      if (result.response !== 1 || reports.length === 1) return
    }
  }

  private async save(
    report: ClientDiagnosticReport,
    show: (options: MessageBoxOptions) => Promise<{ response: number }>,
    parent?: BrowserWindow,
  ): Promise<void> {
    if (parent?.isDestroyed()) return
    const m = this.locale().messages
    const stamp = report.time.slice(0, 19).replaceAll(/[-:]/gu, '')
    const options: SaveDialogOptions = {
      title: m.diagnosticSave,
      defaultPath: 'QingClaw-' + report.category + '-' + stamp + 'Z-' + report.id.slice(0, 8) + '.txt',
      filters: [{ name: 'TXT', extensions: ['txt'] }],
    }
    const result = await (parent ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options))
    if (result.canceled || !result.filePath) return
    try {
      await writeFile(result.filePath, report.text, { flag: 'wx', mode: 0o600 })
    } catch {
      const choice = await show({ type: 'warning', message: m.diagnosticFailed, buttons: [m.copy, m.cancel], cancelId: 1 })
      if (choice.response === 0) await clipboard.writeText(report.text)
      return
    }
    try { shell.showItemInFolder(result.filePath) } catch {
      await show({ message: m.reportRevealFailed, detail: result.filePath })
    }
  }
}
