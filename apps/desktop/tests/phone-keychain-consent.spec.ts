import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AccountUserId } from '@deepseek-ai/dsh-deepseek-account/types'
import type { BrowserWindow } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPhoneAccount } from '../src/mobile/create-phone-account.ts'
import { requestPairingKeychainAccess } from '../src/mobile/pairing-keychain-dialog.ts'
import { MobileRelay, parseRoom } from '../src/mobile/mobile-relay.ts'
import type { RemoteMobileBridge } from '../src/mobile/remote-mobile-bridge.ts'

const safeStorage = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn(() => true),
  encryptString: vi.fn((value: string) => Buffer.from(value)),
  decryptString: vi.fn((bytes: Buffer) => bytes.toString()),
}))
vi.mock('electron', () => ({ safeStorage }))
vi.mock('../src/mobile/pairing-keychain-dialog.ts', () => ({ requestPairingKeychainAccess: vi.fn() }))
vi.mock('../src/mobile-pairing-window.ts', () => ({
  MobilePairingWindow: class {
    constructor(private readonly bridge: RemoteMobileBridge) {}
    async open() { await this.bridge.start() }
    async dispose(options?: { preserveRoom?: boolean }) { await this.bridge.stop(options) }
  },
}))

const confirm = vi.mocked(requestPairingKeychainAccess)
const session = { origin: 'https://qingclaw.com', token: 'fixture', userId: brandString<AccountUserId>('user-1'), requestHeaders: {} }
const parent = {} as BrowserWindow
let dispose: (() => Promise<void>) | undefined

function room(id: string) {
  return {
    id, desktop_token: 'd'.repeat(32), pairing_secret: 'p'.repeat(32),
    pairing_expires_at: new Date(Date.now() + 300_000).toISOString(),
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  }
}

async function fixture(saved = false) {
  const directory = await mkdtemp(join(tmpdir(), 'qingclaw-phone-consent-'))
  const pairingPath = join(directory, 'mobile-pairing.json')
  if (saved) {
    const record = { version: 1, origin: session.origin, accountId: session.userId, room: parseRoom(room('saved')) }
    await writeFile(pairingPath, 'encrypted:' + Buffer.from(JSON.stringify(record)).toString('base64'))
  }
  const request = vi.fn<typeof fetch>(async () => Response.json(room('fresh')))
  vi.stubGlobal('fetch', request)
  const firstConnection = Promise.withResolvers<string>()
  const connected: string[] = []
  vi.spyOn(MobileRelay.prototype, 'open').mockImplementation(function (this: MobileRelay) {
    connected.push(this.room.id)
    firstConnection.resolve(this.room.id)
  })
  const account = createPhoneAccount({
    pairingPath, platformOrigin: () => session.origin, designCss: () => '', locale: () => 'zh',
    harnessUrl: () => undefined, harnessCookie: () => undefined, mainWindow: () => undefined,
  }, 'darwin')
  dispose = async () => {
    try { await account.close({ preserveRoom: true }) }
    finally { await rm(directory, { recursive: true, force: true }) }
  }
  return { account, pairingPath, request, connected, firstConnection: firstConnection.promise }
}

function pendingConfirmation() {
  const shown = Promise.withResolvers<undefined>()
  const answer = Promise.withResolvers<boolean>()
  confirm.mockImplementationOnce(() => {
    shown.resolve(undefined)
    return answer.promise
  })
  return { shown: shown.promise, answer }
}

beforeEach(() => {
  vi.clearAllMocks()
  confirm.mockResolvedValue(true)
  safeStorage.isEncryptionAvailable.mockReturnValue(true)
})
afterEach(async () => {
  try { await dispose?.() } finally {
    dispose = undefined
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  }
})

it('waits for explicit consent before the first pairing uses the keychain', async () => {
  const { account, pairingPath, request, firstConnection } = await fixture()
  await account.setSession(session)
  expect(confirm).not.toHaveBeenCalled()
  expect(safeStorage.isEncryptionAvailable).not.toHaveBeenCalled()
  const { shown, answer } = pendingConfirmation()
  const opening = account.open(parent, '连接手机')
  try {
    await shown
    expect(request).not.toHaveBeenCalled()
    expect(safeStorage.isEncryptionAvailable).not.toHaveBeenCalled()
  } finally { answer.resolve(true) }
  await opening
  await expect(firstConnection).resolves.toBe('fresh')
  expect(safeStorage.encryptString).toHaveBeenCalledOnce()
  expect(await readFile(pairingPath, 'utf8')).toMatch(/^encrypted:/)
})

it('restores an approved encrypted pairing only after the user grants access and reuses their choice', async () => {
  const { account, request, connected } = await fixture(true)
  const { shown, answer } = pendingConfirmation()
  const restoring = account.setSession(session)
  try {
    await shown
    expect(safeStorage.isEncryptionAvailable).not.toHaveBeenCalled()
    expect(safeStorage.decryptString).not.toHaveBeenCalled()
  } finally { answer.resolve(true) }
  await restoring
  expect(connected).toEqual(['saved'])
  await account.setSession({ ...session, token: 'refreshed' })
  expect(confirm).toHaveBeenCalledOnce()
  expect(connected).toEqual(['saved', 'saved'])
  expect(request).not.toHaveBeenCalled()
})

it('discards the saved connection after a skip and opens a fresh in-memory pairing on request', async () => {
  const { account, pairingPath, request, connected, firstConnection } = await fixture(true)
  confirm.mockResolvedValue(false)
  await account.setSession(session)
  expect(confirm).toHaveBeenCalledOnce()
  expect(connected).toEqual([])
  expect(request).not.toHaveBeenCalled()
  await expect(readFile(pairingPath)).rejects.toMatchObject({ code: 'ENOENT' })

  await account.setSession({ ...session, token: 'refreshed' })
  await account.open(parent, '连接手机')
  await expect(firstConnection).resolves.toBe('fresh')
  expect(request).toHaveBeenCalledOnce()
  expect(confirm).toHaveBeenCalledOnce()
  expect(safeStorage.isEncryptionAvailable).not.toHaveBeenCalled()
  expect(safeStorage.decryptString).not.toHaveBeenCalled()
  expect(safeStorage.encryptString).not.toHaveBeenCalled()
  await expect(readFile(pairingPath)).rejects.toMatchObject({ code: 'ENOENT' })
  await account.close({ preserveRoom: true })
  const [target, options] = request.mock.calls.at(-1)!
  expect(target).toEqual(new URL('/auth-api/v0/dsh/mobile/rooms/fresh', session.origin))
  expect(options?.method).toBe('DELETE')
})

it('uses an in-memory pairing when macOS declines the keychain request', async () => {
  const { account, pairingPath, firstConnection } = await fixture()
  safeStorage.isEncryptionAvailable.mockReturnValue(false)
  await account.setSession(session)
  await account.open(parent, '连接手机')
  await expect(firstConnection).resolves.toBe('fresh')
  expect(confirm).toHaveBeenCalledOnce()
  expect(safeStorage.isEncryptionAvailable).toHaveBeenCalled()
  expect(safeStorage.encryptString).not.toHaveBeenCalled()
  await expect(readFile(pairingPath)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('retains the encrypted pairing across a restart when Keychain is temporarily unavailable', async () => {
  const { account, pairingPath, connected } = await fixture(true)
  const original = await readFile(pairingPath)
  safeStorage.isEncryptionAvailable.mockReturnValue(false)
  await account.setSession(session)
  await account.close({ preserveRoom: true })
  expect(connected).toEqual([])
  expect(await readFile(pairingPath)).toEqual(original)
})

it('preserves the saved pairing when the desktop closes with the question unanswered', async () => {
  const { account, pairingPath, connected } = await fixture(true)
  const original = await readFile(pairingPath)
  const { shown, answer } = pendingConfirmation()
  const restoring = account.setSession(session)
  try {
    await shown
    const closing = account.close({ preserveRoom: true })
    // A late native dialog result cannot authorize a session that has already closed.
    answer.resolve(true)
    await Promise.all([closing, restoring])
  } finally { answer.resolve(true) }
  expect(safeStorage.isEncryptionAvailable).not.toHaveBeenCalled()
  expect(connected).toEqual([])
  expect(await readFile(pairingPath)).toEqual(original)
})
