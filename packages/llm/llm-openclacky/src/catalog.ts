/**
 * The OpenClacky model catalog this provider serves, and the wire protocol each
 * model speaks. One gateway, three protocols: the Claude aliases are answered
 * only over Bedrock Converse, the `abs-gpt-*` aliases need OpenAI Responses to
 * carry function tools, and everything else is OpenAI Chat Completions.
 *
 * @module @qinglion/dsh-llm-openclacky/catalog
 */
import type { ModelModality } from '@deepseek-ai/dsh-llm'

/** Wire protocol one OpenClacky model speaks. */
export type OpenclackyProtocol = 'openai-completions' | 'openai-responses' | 'bedrock-converse'

/** One catalog entry: identity, protocol, and the capabilities this route declares. */
export interface OpenclackyModel {
  /** Model id accepted by `GenerateOptions.model` and sent to the gateway. */
  readonly id: string
  /** Selector label. */
  readonly name: string
  /** Keep this ID available for saved sessions but omit it from the picker. */
  readonly hidden?: boolean
  /** Protocol the gateway serves this model with. */
  readonly protocol: OpenclackyProtocol
  /** Maximum combined request and response context in tokens. */
  readonly contextWindow: number
  /** Maximum output tokens the gateway accepts for this model. */
  readonly maxTokens: number
  /** Request modalities the model accepts; the gateway rejects images on every other alias. */
  readonly input: readonly ModelModality[]
}

/**
 * Chat model IDs in OpenClacky 1.5.31 preset order (lib/clacky/providers.rb).
 * The picker omits DeepSeek, Kimi, GLM and retired aliases. New GPT aliases
 * use the same local context and output limits as the existing GPT routes.
 */
export const MODELS: readonly OpenclackyModel[] = [
  { id: 'auto', name: 'Auto', protocol: 'openai-completions', contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'] },
  { id: 'abs-claude-fable-5-2', name: 'Claude Fable 5.2', protocol: 'bedrock-converse', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'] },
  { id: 'abs-claude-fable-5-1', name: 'Claude Fable 5.1', protocol: 'bedrock-converse', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'] },
  { id: 'abs-claude-fable-5', name: 'Claude Fable 5', protocol: 'bedrock-converse', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'] },
  { id: 'abs-claude-opus-5-5', name: 'Claude Opus 5.5', protocol: 'bedrock-converse', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'] },
  { id: 'abs-claude-opus-5', name: 'Claude Opus 5', protocol: 'bedrock-converse', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'] },
  { id: 'abs-claude-opus-4-8', name: 'Claude Opus 4.8', protocol: 'bedrock-converse', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'] },
  { id: 'abs-claude-sonnet-5-5', name: 'Claude Sonnet 5.5', protocol: 'bedrock-converse', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'] },
  { id: 'abs-claude-sonnet-5', name: 'Claude Sonnet 5', protocol: 'bedrock-converse', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'] },
  { id: 'abs-claude-haiku-5-5', name: 'Claude Haiku 5.5', protocol: 'bedrock-converse', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'] },
  { id: 'oc-gpt-6.3-astra', name: 'GPT-6.3 Astra (OC)', protocol: 'openai-completions', contextWindow: 1050000, maxTokens: 128000, input: ['text', 'image'] },
  { id: 'oc-gpt-6.2-astra', name: 'GPT-6.2 Astra (OC)', protocol: 'openai-completions', contextWindow: 1050000, maxTokens: 128000, input: ['text', 'image'] },
  { id: 'oc-gpt-6.2-sol', name: 'GPT-6.2 Sol (OC)', protocol: 'openai-completions', contextWindow: 1050000, maxTokens: 128000, input: ['text', 'image'] },
  { id: 'oc-gpt-6-luna', name: 'GPT-6 Luna (OC)', protocol: 'openai-completions', contextWindow: 1050000, maxTokens: 128000, input: ['text', 'image'] },
  { id: 'or-gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', protocol: 'openai-completions', contextWindow: 1048576, maxTokens: 65536, input: ['text', 'image'] },
  { id: 'or-gemini-4-argon', name: 'Gemini 4 Argon', protocol: 'openai-completions', contextWindow: 1048576, maxTokens: 65536, input: ['text', 'image'] },
  { id: 'or-gemini-3-1-pro', name: 'Gemini 3.1 Pro', protocol: 'openai-completions', contextWindow: 1048576, maxTokens: 65536, input: ['text', 'image'] },
  { id: 'or-gemini-3-8-flash', name: 'Gemini 3.8 Flash', protocol: 'openai-completions', contextWindow: 1048576, maxTokens: 65536, input: ['text', 'image'] },
  { id: 'abs-gpt-6.3-astra', name: 'GPT-6.3 Astra (ABS)', protocol: 'openai-responses', contextWindow: 1050000, maxTokens: 128000, input: ['text', 'image'] },
  { id: 'abs-gpt-6.2-astra', name: 'GPT-6.2 Astra (ABS)', protocol: 'openai-responses', contextWindow: 1050000, maxTokens: 128000, input: ['text', 'image'] },
  { id: 'abs-gpt-6.2-sol', name: 'GPT-6.2 Sol (ABS)', protocol: 'openai-responses', contextWindow: 1050000, maxTokens: 128000, input: ['text', 'image'] },
  { id: 'abs-gpt-6-luna', name: 'GPT-6 Luna (ABS)', protocol: 'openai-responses', contextWindow: 1050000, maxTokens: 128000, input: ['text', 'image'] },

  // Keep the original wire format and image support for saved sessions.
  { id: 'dsk-deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', protocol: 'openai-completions', contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'], hidden: true },
  { id: 'dsk-deepseek-v4-pro', name: 'DeepSeek V4 Pro', protocol: 'openai-completions', contextWindow: 1000000, maxTokens: 65536, input: ['text'], hidden: true },
  { id: 'abs-gpt-6.1-sol', name: 'GPT-6.1 Sol', protocol: 'openai-responses', contextWindow: 1050000, maxTokens: 128000, input: ['text', 'image'], hidden: true },
  { id: 'abs-gpt-6-astra', name: 'GPT-6 Astra', protocol: 'openai-responses', contextWindow: 1050000, maxTokens: 128000, input: ['text', 'image'], hidden: true },
  { id: 'abs-gpt-6-sol', name: 'GPT-6 Sol', protocol: 'openai-responses', contextWindow: 1050000, maxTokens: 128000, input: ['text', 'image'], hidden: true },
  { id: 'abs-gpt-5.6-sol', name: 'GPT-5.6 Sol', protocol: 'openai-responses', contextWindow: 1050000, maxTokens: 128000, input: ['text', 'image'], hidden: true },
  { id: 'abs-gpt-5.6-terra', name: 'GPT-5.6 Terra', protocol: 'openai-responses', contextWindow: 1050000, maxTokens: 128000, input: ['text', 'image'], hidden: true },
  { id: 'abs-gpt-5.6-luna', name: 'GPT-5.6 Luna', protocol: 'openai-responses', contextWindow: 1050000, maxTokens: 128000, input: ['text', 'image'], hidden: true },
  { id: 'abs-claude-opus-4-7', name: 'Claude Opus 4.7', protocol: 'bedrock-converse', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'], hidden: true },
  { id: 'abs-claude-sonnet-4-6', name: 'Claude Sonnet 4.6', protocol: 'bedrock-converse', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'], hidden: true },
  { id: 'abs-claude-haiku-4-5', name: 'Claude Haiku 4.5', protocol: 'bedrock-converse', contextWindow: 200000, maxTokens: 64000, input: ['text', 'image'], hidden: true },
  { id: 'oc-glm-5.3', name: 'GLM 5.3', protocol: 'openai-completions', contextWindow: 1000000, maxTokens: 65536, input: ['text'], hidden: true },
  { id: 'oc-kimi-k3', name: 'Kimi K3', protocol: 'openai-completions', contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'], hidden: true },
]

/**
 * Models served over one protocol, in catalog order.
 * @param protocol - wire protocol to select.
 * @returns the catalog entries that speak it.
 */
export function modelsFor(protocol: OpenclackyProtocol): readonly OpenclackyModel[] {
  return MODELS.filter(model => model.protocol === protocol)
}

/**
 * Resolve the protocol a model id speaks.
 *
 * Mirrors OpenClacky's own client: `abs-claude-*` is Bedrock Converse,
 * `abs-gpt-*` is OpenAI Responses, and every other alias is Chat Completions.
 * @param model - model id from the request.
 * @returns the protocol serving that id.
 */
export function protocolOf(model: string): OpenclackyProtocol {
  if (model.startsWith('abs-claude-')) return 'bedrock-converse'
  if (model.startsWith('abs-gpt-')) return 'openai-responses'
  return 'openai-completions'
}
