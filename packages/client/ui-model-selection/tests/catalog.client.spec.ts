import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { describe, expect, it, vi } from 'vitest'
import { ModelCatalogDirectory } from '../src/client/catalog.ts'

const catalog = (model: string): ModelCatalog => ({
  default: { provider: 'fixture', model },
  routableProviders: ['fixture'],
  groups: [{ id: 'fixture', name: 'Fixture', models: [{ id: model, name: model }] }],
  failures: [],
})

function directory(models: () => Promise<unknown>): ModelCatalogDirectory {
  // The providing plugin's context, scripted down to the one method it calls.
  return new ModelCatalogDirectory({ remote: { models: { catalog: models } } } as never)
}

describe('ModelCatalogDirectory', () => {
  it('shares one failing request, exposes the RPC error, and permits a retry', async () => {
    const models = vi.fn()
      .mockResolvedValueOnce({
        ok: false, error: new RemoteError('gateway/internal', 'catalog offline', {}),
      })
      .mockResolvedValueOnce({ ok: true, value: catalog('recovered') })
    const subject = directory(models)

    const first = subject.load()
    expect(subject.load()).toBe(first)
    await expect(first).rejects.toThrow('gateway/internal: catalog offline')
    expect(subject.store.getSnapshot()).toMatchObject({ status: 'error', error: 'gateway/internal: catalog offline' })
    expect(await subject.read()).toBe(subject.store.getSnapshot())
    expect(models).toHaveBeenCalledOnce()
    await expect(subject.load()).resolves.toEqual(catalog('recovered'))
    expect(models).toHaveBeenCalledTimes(2)
  })

  it('settles existing readers when the replacement catalog method throws before returning a Promise', async () => {
    const stale = Promise.withResolvers<unknown>()
    const models = vi.fn()
      .mockReturnValueOnce(stale.promise)
      .mockImplementationOnce(() => { AbortSignal.abort('catalog unavailable').throwIfAborted() })
      .mockResolvedValueOnce({ ok: true, value: catalog('recovered') })
    const subject = directory(models)
    const waiting = subject.read()
    const old = subject.load()
    const refresh = subject.refresh()
    await expect(refresh).resolves.toBeUndefined()
    const failure = { status: 'error', value: null, error: 'catalog unavailable' }
    await expect(waiting).resolves.toEqual(failure)
    stale.resolve({ ok: true, value: catalog('stale') })
    await old
    expect(subject.store.getSnapshot()).toEqual(failure)
    await subject.refresh()
    expect(subject.store.getSnapshot().value).toEqual(catalog('recovered'))
  })

  it('rejects the shared selector load while readers follow a retry started by an error subscriber', async () => {
    const error = new Error('catalog method removed')
    const models = vi.fn()
      .mockImplementationOnce(() => { throw error })
      .mockResolvedValueOnce({ ok: true, value: catalog('new') })
    const subject = directory(models)
    const unsubscribe = subject.store.subscribe(() => {
      if (subject.store.getSnapshot().status === 'error') subject.resetGeneration()
    })
    try {
      const first = subject.load()
      expect(subject.load()).toBe(first)
      const waiting = subject.read()
      expect(models).toHaveBeenCalledOnce()
      await expect(first).rejects.toBe(error)
      await expect(waiting).resolves.toMatchObject({ status: 'ready', value: catalog('new') })
      expect(models).toHaveBeenCalledTimes(2)
    } finally {
      unsubscribe()
    }
  })

  it('shares the initial read with a selector that opens during the loading notification', async () => {
    const models = vi.fn().mockResolvedValue({ ok: true, value: catalog('current') })
    const subject = directory(models)
    let opened = false
    const unsubscribe = subject.store.subscribe(() => {
      if (opened || subject.store.getSnapshot().status !== 'loading') return
      opened = true
      void subject.load()
    })
    const initial = subject.read()
    expect(models).toHaveBeenCalledOnce()
    expect(await initial).toMatchObject({ status: 'ready', value: catalog('current') })
    unsubscribe()
  })

  it('does not publish a successful result from an invalidated generation', async () => {
    const first = Promise.withResolvers<unknown>()
    const second = Promise.withResolvers<unknown>()
    const models = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const subject = directory(models)

    const stale = subject.load()
    subject.resetGeneration()
    first.resolve({ ok: true, value: catalog('stale') })
    await expect(stale).resolves.toEqual(catalog('stale'))
    expect(subject.store.getSnapshot()).toMatchObject({ value: null, status: 'loading' })
    second.resolve({ ok: true, value: catalog('fresh') })
    await vi.waitFor(() => {
      expect(subject.store.getSnapshot()).toMatchObject({ value: catalog('fresh'), status: 'ready' })
    })
  })

  it('does not publish a failure from an invalidated generation', async () => {
    const first = Promise.withResolvers<unknown>()
    const second = Promise.withResolvers<unknown>()
    const models = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const subject = directory(models)

    const stale = subject.load()
    subject.resetGeneration()
    first.reject(new Error('stale failure'))
    await expect(stale).rejects.toThrow('stale failure')
    expect(subject.store.getSnapshot()).toMatchObject({ value: null, status: 'loading', error: null })
    second.resolve({ ok: true, value: catalog('fresh') })
    await vi.waitFor(() => {
      expect(subject.store.getSnapshot()).toMatchObject({ value: catalog('fresh'), status: 'ready' })
    })
  })

  it('settles retries with the latest catalog even when an older request is pending', async () => {
    const first = Promise.withResolvers<unknown>()
    const second = Promise.withResolvers<unknown>()
    const replacement = Promise.withResolvers<unknown>()
    const subject = directory(vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(replacement.promise))
    const retry = async () => {
      await subject.refresh()
      return subject.store.getSnapshot()
    }
    const early = retry()
    const firstRead = subject.load()
    const late = retry()
    const secondRead = subject.load()
    subject.resetGeneration()
    first.resolve({ ok: true, value: catalog('stale') })
    await firstRead
    replacement.resolve({ ok: false, error: new RemoteError('gateway/internal', 'offline', {}) })
    const failure = { value: null, status: 'error', error: 'gateway/internal: offline' }
    await expect(early).resolves.toEqual(failure)
    await expect(late).resolves.toEqual(failure)
    second.resolve({ ok: true, value: catalog('older') })
    await secondRead
    expect(subject.store.getSnapshot()).toEqual(failure)
  })

  it('waits for the new login when the first catalog has not loaded yet', async () => {
    const stale = Promise.withResolvers<unknown>()
    const fresh = Promise.withResolvers<unknown>()
    const subject = directory(vi.fn().mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise))
    const first = subject.read()
    subject.resetAccount()
    stale.resolve({ ok: true, value: catalog('stale') })
    fresh.resolve({ ok: true, value: catalog('current') })
    await expect(first).resolves.toMatchObject({ status: 'ready', value: catalog('current') })
    expect(subject.store.getSnapshot().value).toEqual(catalog('current'))
  })

  it('keeps other providers while a login change retires an older catalog read', async () => {
    const selection = { provider: 'deepseek-account', model: 'shared' }
    const original: ModelCatalog = {
      ...catalog('other'),
      default: selection,
      auxiliaryAutomatic: selection,
      routableProviders: [selection.provider, 'fixture'],
      groups: [{ id: selection.provider, name: 'Account', models: [{ id: 'shared', name: 'Old', rate: 2 }] }, ...catalog('other').groups],
      failures: [{ id: 'third', name: 'Third', message: 'unavailable' }],
    }
    const stale = Promise.withResolvers<unknown>()
    const fresh = Promise.withResolvers<unknown>()
    const subject = directory(vi.fn()
      .mockResolvedValueOnce({ ok: true, value: original })
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise))
    await subject.load()
    const old = subject.load(true)
    subject.resetAccount()
    stale.resolve({ ok: true, value: original })
    await old
    expect(subject.store.getSnapshot()).toMatchObject({
      status: 'loading',
      value: { ...catalog('other'), failures: original.failures, default: selection, auxiliaryAutomatic: null },
    })
    fresh.resolve({ ok: true, value: catalog('new') })
    expect(await subject.read()).toMatchObject({ status: 'ready', value: catalog('new') })
  })

  it('contains refresh failures while retaining old data and clears it on a failed Host reset', async () => {
    const models = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: catalog('old') })
      .mockRejectedValueOnce('refresh failed')
      .mockRejectedValueOnce(new Error('reset failed'))
    const subject = directory(models)
    await subject.load()

    await subject.refresh()
    expect(subject.store.getSnapshot()).toEqual({
      value: catalog('old'), status: 'error', error: 'refresh failed',
    })

    subject.resetGeneration()
    await vi.waitFor(() => {
      expect(subject.store.getSnapshot()).toEqual({
        value: null, status: 'error', error: 'reset failed',
      })
    })
  })
})
