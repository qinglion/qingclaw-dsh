/**
 * Route configuration the Converse transport reads.
 * @module @qinglion/dsh-llm-openclacky/types
 */
import type { ImageBlock, ModelModality } from '@deepseek-ai/dsh-llm'

/** One model the Converse route serves. */
export interface ConverseModel {
  /** Model id sent to the gateway. */
  readonly id: string
  /** Selector label. */
  readonly name: string
  /** Maximum combined request and response context in tokens. */
  readonly contextWindow: number
  /** Maximum output tokens for one request. */
  readonly maxTokens: number
  /** Request modalities this model accepts. */
  readonly input: readonly ModelModality[]
}

/** Inline image the Converse request carries. */
export interface ConverseImage {
  /** Converse image format: `png`, `jpeg`, `gif`, or `webp`. */
  readonly format: string
  /** Base64-encoded image bytes. */
  readonly bytes: string
}

/** Everything the Converse transport needs to build one request. */
export interface ConverseRouteConfig {
  /** Registered route this transport serves. */
  readonly provider: string
  /** Gateway origin, without a trailing slash. */
  readonly baseURL: string
  /** Models the route advertises. */
  readonly models: readonly ConverseModel[]
  /** Total request budget in milliseconds. */
  readonly timeoutMs: number
  /**
   * Resolve one image block to inline bytes; returning undefined sends the
   * block's placeholder text instead.
   */
  readonly images?: (block: ImageBlock) => ConverseImage | undefined
}
