import { expect, it } from 'vitest'
import { recognitionOptions } from '../src/recognition-capabilities.ts'

it('adopts account upload ceilings and modes without exceeding local parser limits', () => {
  const mib = 1024 * 1024
  expect(recognitionOptions('ocr', undefined).maxBytes).toBe(20 * mib)
  const limits = recognitionOptions('ocr', {
    model: 'ocr', version: 'v3', formats: ['tiff'], max_bytes: 110 * mib, fields: { purpose: { enum: ['text_recognition'] } },
  })
  expect(limits.maxBytes).toBe(100 * mib)
  limits.check('sample.TIF', 100 * mib, 'text_recognition')
  expect(() => { limits.check('sample.TIF', 100 * mib + 1) }).toThrow()
  expect(() => { limits.check('document.jpg', mib) }).toThrow()
  expect(() => { limits.check('sample.TIF', mib, 'rich_layout_recognition') }).toThrow()
  const asr = recognitionOptions('asr', { model: 'asr', version: 'v1', max_bytes: mib, max_seconds: 30, formats: ['wav'] })
  expect(asr).toMatchObject({ maxBytes: mib, maxSeconds: 30 })
  expect(() => recognitionOptions('asr', { max_bytes: -1 })).toThrow()
})
