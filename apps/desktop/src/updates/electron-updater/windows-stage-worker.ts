/** Owns the detached NSIS process and its private pipes away from Electron's main thread. */
import { spawn } from 'node:child_process'
import { dirname } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'

const port = parentPort
const path: unknown = workerData
if (!port || typeof path !== 'string') throw /* plain-error: Only the desktop worker launcher supplies this port and path. */ new Error('desktop update: missing installer worker input')
const child = spawn(path, ['--updated', '/S', '--force-run', '/DSH_STAGE_V1'], {
  cwd: dirname(path), detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
})
let committing = false

function cancel(): void {
  child.stdin.destroy()
  child.stdout.destroy()
}

port.on('message', (command: unknown) => {
  if (command === 'commit' && !committing) {
    committing = true
    child.stdin.end('C')
  } else {
    cancel()
  }
})
child.stdin.on('error', cancel)
child.stdout.on('error', cancel)
child.on('error', cancel)
child.stdout.on('data', (bytes: Buffer) => {
  const reply = bytes.toString()
  port.postMessage(reply)
  if (committing && reply === 'K') {
    child.stdout.destroy()
    child.unref()
    port.close()
  }
})
child.once('close', (code) => {
  process.exitCode = code ?? 1
  port.close()
})
