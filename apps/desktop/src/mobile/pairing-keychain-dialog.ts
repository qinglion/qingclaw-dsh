/** The app's consent prompt precedes the macOS Keychain prompt for phone pairing. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { app, dialog, type BrowserWindow, type MessageBoxOptions } from 'electron'

const copy = {
  zh: {
    message: '允许青狮使用钥匙串记住手机配对吗？',
    detail: '保存或恢复配对时，macOS 可能会提示青狮要访问“qingclaw Safe Storage”。如果需要密码，请在系统弹窗中输入登录钥匙串的密码。\n\n跳过后需重新扫码连接手机。这次连接只保留到退出青狮。',
    allow: '使用钥匙串',
    skip: '本次跳过',
  },
  en: {
    message: 'Allow QingClaw to use Keychain for phone pairing?',
    detail: 'To save or restore your pairing, macOS may ask to open “qingclaw Safe Storage”. If it asks for your login keychain password, enter it in the system dialog.\n\nIf you skip, scan the QR code again to connect your phone. The connection lasts until you quit QingClaw.',
    allow: 'Use Keychain',
    skip: 'Skip for now',
  },
}

function waitForOwner(owner: () => BrowserWindow | undefined, signal: AbortSignal): Promise<BrowserWindow> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      app.off('browser-window-focus', check)
      signal.removeEventListener('abort', cancel)
    }
    const check = (): void => {
      const parent = owner()
      if (!parent || parent.isDestroyed() || !parent.isVisible() || !parent.isFocused()) return
      cleanup()
      resolve(parent)
    }
    const cancel = (): void => { cleanup(); reject(new DOMException('Phone pairing canceled', 'AbortError')) }
    app.on('browser-window-focus', check)
    signal.addEventListener('abort', cancel, { once: true })
    check()
  })
}

/**
 * @param locale - Desktop phone-pairing language.
 * @param owner - Current product window; the sheet waits for it to reach the foreground.
 * @param signal - Cancels the request when its account or application session ends.
 * @returns The user's choice. An interrupted request rejects without recording a choice.
 */
export async function requestPairingKeychainAccess(
  locale: 'zh' | 'en',
  owner: () => BrowserWindow | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  const parent = await waitForOwner(owner, signal)
  signal.throwIfAborted()
  if (parent.isDestroyed()) throw new HarnessError('Phone pairing window closed', 'MOBILE_PAIRING_STOPPED')
  const closed = new AbortController()
  const stop = (): void => { closed.abort() }
  parent.once('closed', stop)
  const { message, detail, allow, skip } = copy[locale]
  const options: MessageBoxOptions = {
    type: 'question', message, detail, buttons: [allow, skip], defaultId: 1, cancelId: 1,
    signal: AbortSignal.any([signal, closed.signal]),
  }
  try {
    const { response } = await dialog.showMessageBox(parent, options)
    signal.throwIfAborted()
    closed.signal.throwIfAborted()
    return response === 0
  } finally {
    parent.off('closed', stop)
  }
}

/**
 * @param locale - active product language.
 * @param parent - desktop window receiving the explicit full-access request.
 * @param signal - cancelled when the request, account or connection expires.
 * @returns whether the owner approved this one remote Web session.
 */
export async function requestWebAccess(
  locale: 'zh' | 'en',
  parent: BrowserWindow | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  const cancelled = () => signal.aborted
  if (cancelled() || !parent || parent.isDestroyed()) return false
  const prompt = locale === 'zh' ? {
    message: '允许已配对的手机完整访问这台电脑上的青狮龙虾？',
    detail: '多端连接内测将授予所有者权限，包括查看所有会话、操作本地文件和运行命令。仅在你刚刚发起连接时允许。退出内测或断开后需重新确认。',
    buttons: ['允许本次访问', '拒绝'],
  } : {
    message: 'Allow full QingClaw access from the paired phone?',
    detail: 'This preview grants owner access to all sessions, local files, and commands. Approve only a request you just made. Closing the preview or disconnecting ends access.',
    buttons: ['Allow once', 'Deny'],
  }
  const result = await dialog.showMessageBox(parent, { ...prompt, signal, type: 'warning', defaultId: 1, cancelId: 1 })
  return !cancelled() && !parent.isDestroyed() && result.response === 0
}
