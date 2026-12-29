import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { expect, it } from 'vitest'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { Config, DEFAULT_BASE_URL, plainOptions, resolveOptions } from '../src/config.ts'

it('defaults Chat Completions to QingClaw and keeps model listing at the gateway root', () => {
  const resolved = resolveOptions({})
  expect(resolved.imageReadBatchSize).toBe(4)
  expect(resolved.imageReadPreviewBytes).toBe(128 * 1024)
  expect(resolveOptions({ imageReadPreviewBytes: 0 }).imageReadPreviewBytes).toBe(0)
  expect(resolveOptions({ imageReadBatchSize: 0 }).imageReadBatchSize).toBe(0)
  expect(resolved.maxSubagentStreams).toBe(3)
  expect(resolved.maxConcurrentImages).toBe(4)
  expect(resolved.protocol.baseURL).toBe('https://api.qingclaw.com/v1')
  expect(resolved.catalog).toEqual({ url: 'https://api.qingclaw.com/auth-api/v0/dsh/models', timeoutMs: 5_000, maxAgeMs: 600_000 })
  expect(resolveOptions({ baseURL: 'http://127.0.0.1:9/custom/messages' }).catalog.url).toBe('http://127.0.0.1:9/auth-api/v0/dsh/models')
})

it.each(['/anthropic', '/anthropic-key', '/anthropic-key/v1/'])('upgrades the saved QingClaw endpoint %s', (path) => {
  expect(resolveOptions({ baseURL: `https://api.qingclaw.com${path}` }).protocol.baseURL).toBe(DEFAULT_BASE_URL)
})

it('preserves a custom OpenAI-compatible deployment prefix', () => {
  const baseURL = 'https://gateway.example/tenant/v1'
  expect(resolveOptions({ baseURL }).protocol.baseURL).toBe(baseURL)
})

it.each([
  [{ imageReadPreviewBytes: -1 }, /imageReadPreviewBytes/],
  [{ imageReadPreviewBytes: 1.5 }, /imageReadPreviewBytes/],
  [{ imageReadBatchSize: -1 }, /imageReadBatchSize/],
  [{ imageReadBatchSize: 1.5 }, /imageReadBatchSize/],
  [{ maxConcurrentImages: 0 }, /maxConcurrentImages/],
  [{ maxConcurrentImages: 1.5 }, /maxConcurrentImages/],
  [{ maxConcurrentImages: 5 }, /maxConcurrentImages/],
  [{ maxSubagentStreams: 0 }, /maxSubagentStreams must be a positive safe integer/],
  [{ maxSubagentStreams: 1.5 }, /maxSubagentStreams must be a positive safe integer/],
  [{ modelTokenTimeoutMs: 0 }, /modelTokenTimeoutMs must be a positive finite number/],
  [{ modelTokenTimeoutMs: MAX_TIMER_DELAY_MS + 1 }, /modelTokenTimeoutMs must be a positive finite number/],
  [{ models: [] }, /models is not configurable/],
  [{ modelOverrides: { '': {} } }, /modelOverrides keys must be non-empty model ids/],
  [{ modelOverrides: { 'qwen-plus': { id: 'other' } } }, /modelOverrides\.qwen-plus sets "id"/],
])('rejects %j', (options, message) => {
  const resolve = () => { Reflect.apply(resolveOptions, undefined, [options]) }
  expect(resolve).toThrow(message)
  if ('modelTokenTimeoutMs' in options || 'models' in options || 'modelOverrides' in options) {
    expect(resolve).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }))
  }
})

it('reads current Config values and resolves declared overrides', () => {
  const options = plainOptions(Config({
    modelTokenTimeoutMs: 7,
    maxSubagentStreams: 2,
    imageReadBatchSize: 3,
    maxConcurrentImages: 3,
    modelOverrides: { 'qwen-plus': { contextWindow: 9, inputModalities: [] } },
  }))
  expect(options).toMatchObject({
    modelTokenTimeoutMs: 7,
    maxSubagentStreams: 2,
    imageReadBatchSize: 3,
    maxConcurrentImages: 3,
    modelOverrides: { 'qwen-plus': { contextWindow: 9 } },
  })
  expect(resolveOptions(options).maxSubagentStreams).toBe(2)
  expect(resolveOptions(options).maxConcurrentImages).toBe(3)
  expect(options).not.toHaveProperty('models')
})

it('uses the launch gateway after explicit settings and before the production default', () => {
  const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: {
    QINGCLAW_INFERENCE_ORIGIN: 'https://gateway.test/deployment/',
  } }])
  expect(resolveOptions({}, environment).protocol.baseURL).toBe('https://gateway.test/deployment/v1')
  expect(resolveOptions({ baseURL: 'https://profile.test/v1' }, environment).protocol.baseURL).toBe('https://profile.test/v1')
})

it('accepts only bounded historical OCR declarations and keeps them out of protocol options', () => {
  const history = [{ model: 'reader', version: 'v1' }]
  const options = plainOptions(Config({ ocrPreviousCapabilities: history }))
  expect(options.ocrPreviousCapabilities).toEqual(history)
  expect(resolveOptions(options).protocol).not.toHaveProperty('ocrPreviousCapabilities')
  for (const entries of [[{ version: 'v1' }], [{ model: 'reader', version: '' }], Array(65).fill(history[0])]) {
    expect(() => Config({ ocrPreviousCapabilities: entries })).toThrow()
  }
})
