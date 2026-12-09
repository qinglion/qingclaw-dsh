// cmd.exe reads batch text in the console code page. Resolve the installed
// Electron name here so every console uses the same Unicode executable path.
const { spawn } = require('node:child_process')
const { join } = require('node:path')

const resources = join(__dirname, '..', '..')
const electron = join(resources, '..', '青狮龙虾.exe')
const entry = join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')

// Windows broadcasts console events to the attached processes. Electron owns
// graceful shutdown; keep the launcher waiting until Electron has exited.
process.on('SIGINT', () => {})
process.on('SIGBREAK', () => {})
const child = spawn(electron, ['--expose-internals', entry, ...process.argv.slice(2)], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit',
})
child.once('error', (error) => {
  console.error(error.message)
  process.exitCode = 1
})
child.once('exit', (code) => { process.exitCode = code ?? 1 })
