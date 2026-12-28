/** One Host-generation model catalog shared by every Session selector. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelCatalog, ModelCatalogModel } from '@deepseek-ai/dsh-api-settings-controller/types'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'

/** Observable lifecycle of the shared model catalog. */
export interface ModelCatalogState {
  value: ModelCatalog | null
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string | null
}

/** Loads at most one model catalog for the current Host generation. */
export class ModelCatalogDirectory {
  /** Current shared catalog value and load lifecycle. */
  readonly store: SnapshotStore<ModelCatalogState> = createSnapshotStore({
    value: null,
    status: 'idle',
    error: null,
  })

  private readonly reasoning = new Map<string, Map<string, ModelCatalogModel['reasoning']>>()

  /**
   * Read the last advertised reasoning metadata, including unavailable models.
   * @param selection - provider and model whose effort is displayed.
   * @returns reasoning metadata observed during this Host generation.
   */
  reasoningFor(selection: ModelSelection): ModelCatalogModel['reasoning'] {
    return this.reasoning.get(selection.provider)?.get(selection.model)
  }

  private generation = 0
  private inflight: Promise<ModelCatalog> | undefined
  /** Readers follow the latest request even if an invalidation supersedes their own. */
  private pending: PromiseWithResolvers<ModelCatalogState> | undefined

  /**
   * @param ctx - the providing plugin's context, whose `remote:models`
   * namespace carries the Host-generation catalog.
   */
  constructor(private readonly ctx: ClientContext) {}

  /**
   * Return the current generation's catalog, sharing its one in-flight load.
   * @param refresh - re-read the Host catalog even when a value is loaded; the retained value stays visible while the new one loads.
   * @returns the loaded global catalog.
   */
  load(refresh = false): Promise<ModelCatalog> {
    if (this.inflight !== undefined) return this.inflight
    const state = this.store.getSnapshot()
    if (state.status === 'ready' && state.value !== null) {
      // Reopening without an explicit refresh keeps the shared catalog. An
      // explicit refresh re-reads it and asks the Host to reload its provider
      // discovery first, so a model added upstream reaches the menu on this
      // gesture instead of a later one or an app restart.
      if (!refresh) return Promise.resolve(state.value)
      this.invalidate()
    }
    const generation = this.generation
    let request: ReturnType<typeof this.ctx.remote.models.catalog>
    try {
      request = this.ctx.remote.models.catalog(refresh)
    } catch (error) {
      // A withdrawn Remote can throw before returning a Promise. Settle the same readers.
      request = Promise.reject(error instanceof Error ? error : new Error(String(error), { cause: error }))
    }
    const operation = request.then((response) => {
      if (!response.ok) {
        throw new Error(`${response.error.code}: ${response.error.message}`)
      }
      if (generation === this.generation) {
        for (const group of response.value.groups) {
          const models = this.reasoning.get(group.id) ?? new Map<string, ModelCatalogModel['reasoning']>()
          for (const model of group.models) models.set(model.id, model.reasoning)
          this.reasoning.set(group.id, models)
        }
        this.store.set({ value: response.value, status: 'ready', error: null })
      }
      return response.value
    }).catch((error: unknown) => {
      if (generation === this.generation) {
        this.store.update((draft) => {
          draft.status = 'error'
          draft.error = error instanceof Error ? error.message : String(error)
        })
      }
      throw error
    }).finally(() => {
      if (generation !== this.generation || this.inflight !== operation) return
      this.inflight = undefined
      this.pending?.resolve(this.store.getSnapshot())
      this.pending = undefined
    })
    // A subscriber can open a selector synchronously when loading starts.
    this.inflight = operation
    this.pending ??= Promise.withResolvers<ModelCatalogState>()
    this.store.update((draft) => {
      draft.status = 'loading'
      draft.error = null
    })
    return operation
  }

  /**
   * Join the current read without retrying a failed catalog or invalidating a ready one.
   * @returns The latest settled snapshot, including any discovery error.
   */
  read(): Promise<ModelCatalogState> {
    if (this.store.getSnapshot().status === 'idle') {
      void this.load().catch(() => { /* the selector exposes the shared error */ })
    }
    return this.pending?.promise ?? Promise.resolve(this.store.getSnapshot())
  }

  /**
   * Retire the old request before starting a replacement.
   * @param value - catalog entries that may remain visible during this read.
   */
  private invalidate(value = this.store.getSnapshot().value): void {
    this.generation += 1
    this.inflight = undefined
    this.store.set({ value, status: 'idle', error: null })
  }

  /**
   * Invalidate and reload the catalog after a Host-side model input changes.
   * @returns Settlement after the latest read publishes its catalog or error.
   */
  async refresh(): Promise<void> {
    this.invalidate()
    await this.read()
  }

  /** Retire the last login's offers immediately, even when the replacement catalog fails. */
  resetAccount(): void {
    const provider = 'deepseek-account'
    this.reasoning.delete(provider)
    const value = this.store.getSnapshot().value
    const automatic = value?.auxiliaryAutomatic
    this.invalidate(value === null ? null : {
      ...value,
      groups: value.groups.filter(group => group.id !== provider),
      failures: value.failures.filter(failure => failure.id !== provider),
      routableProviders: value.routableProviders.filter(id => id !== provider),
      ...automatic && automatic !== 'primary' && automatic.provider === provider && { auxiliaryAutomatic: null },
    })
    void this.read()
  }

  /** Clear Host-specific values and load the replacement Host generation. */
  resetGeneration(): void {
    this.reasoning.clear()
    this.invalidate(null)
    void this.read()
  }
}
