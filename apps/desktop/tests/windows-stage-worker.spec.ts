/** The worker owns both installer pipes until cancellation or restart acknowledgement. */
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.doUnmock('node:child_process')
  vi.doUnmock('node:worker_threads')
  vi.resetModules()
})

async function worker() {
  const cwd = join('update cache', 'pending')
  const path = join(cwd, 'installer.exe')
  const port = Object.assign(new EventEmitter(), { postMessage: vi.fn(), close: vi.fn() })
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), unref: vi.fn(),
  })
  const spawn = vi.fn(() => child)
  vi.doMock('node:child_process', () => ({ spawn }))
  vi.doMock('node:worker_threads', () => ({ parentPort: port, workerData: path }))
  await import('../src/updates/electron-updater/windows-stage-worker.ts')
  expect(spawn).toHaveBeenCalledExactlyOnceWith(path, ['--updated', '/S', '--force-run', '/DSH_STAGE_V1'], {
    cwd, detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  })
  return { port, child }
}

it('relays the one-byte handshake and releases the installer after acknowledgement', async () => {
  const { port, child } = await worker()
  child.stdout.write('R')
  expect(port.postMessage).toHaveBeenCalledExactlyOnceWith('R')
  expect(child.stdin.readableLength).toBe(0)
  port.emit('message', 'commit')
  expect(child.stdin.read()).toEqual(Buffer.from('C'))
  expect(child.unref).not.toHaveBeenCalled()
  child.stdout.write('K')
  expect(port.postMessage).toHaveBeenLastCalledWith('K')
  expect(child.unref).toHaveBeenCalledOnce()
  expect(port.close).toHaveBeenCalledOnce()
})

it('closes the private pipes without committing when the owner cancels', async () => {
  const { port, child } = await worker()
  port.emit('message', 'cancel')
  expect(child.stdin.destroyed).toBe(true)
  expect(child.stdout.destroyed).toBe(true)
  expect(child.stdin.readableLength).toBe(0)
  expect(child.unref).not.toHaveBeenCalled()
  expect(port.close).not.toHaveBeenCalled()
})
