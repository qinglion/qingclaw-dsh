/** Profile installation on Node hosts with different sets of exposed internal modules. */
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { installRuntimeInterception } from '../src/profile-resolution/resolver.ts'

const { load, exposed } = vi.hoisted(() => ({
  load: vi.fn<(id: string) => unknown>(),
  exposed: vi.fn<(id: string) => boolean>(),
}))
vi.mock('node:module', () => ({ createRequire: () => load, isBuiltin: exposed }))

const { createRequire } = await vi.importActual<typeof import('node:module')>('node:module')
const addon = createRequire(import.meta.url)('node-addon-require-builtin') as { requireBuiltin(id: string): unknown }
const fallback = vi.fn((id: string) => addon.requireBuiltin(id))

beforeEach(() => {
  const argv = process.execArgv
  process.execArgv = ['--expose-internals']
  onTestFinished(() => { process.execArgv = argv })
  fallback.mockClear()
  exposed.mockReset().mockReturnValue(true)
  load.mockReset().mockImplementation((id) => {
    if (id === 'node-addon-require-builtin') return { requireBuiltin: fallback }
    if (!id.startsWith('node:internal/')) throw new Error(`Unexpected require: ${id}`)
    return addon.requireBuiltin(id.slice('node:'.length))
  })
})

function install(): void {
  const registration = installRuntimeInterception({
    profilesDir: import.meta.dirname, profileDir: undefined, entries: [], localPackageNames: [], linkedRoots: [],
  })
  registration.dispose()
}

it('uses the exposed Node loaders without requesting the native addon', () => {
  install()
  expect(load).not.toHaveBeenCalledWith('node-addon-require-builtin')
  expect(load).toHaveBeenCalledWith('node:internal/modules/esm/loader')
  expect(load).toHaveBeenCalledWith('node:internal/modules/cjs/loader')
})

it('uses the addon only for a helper the host keeps private', () => {
  exposed.mockImplementation(id => id !== 'internal/modules/helpers')
  install()
  expect(fallback).toHaveBeenCalledExactlyOnceWith('internal/modules/helpers')
})

it('uses the addon without probing internal modules on ordinary launches', () => {
  process.execArgv = []
  install()
  expect(load).toHaveBeenCalledExactlyOnceWith('node-addon-require-builtin')
  expect(exposed).not.toHaveBeenCalled()
})

it('propagates errors from an exposed loader without retrying through the addon', () => {
  const failure = new Error('loader initialization failed')
  load.mockImplementationOnce(() => { throw failure })
  expect(install).toThrow(failure)
  expect(load).toHaveBeenCalledExactlyOnceWith('node:internal/modules/esm/loader')
})
