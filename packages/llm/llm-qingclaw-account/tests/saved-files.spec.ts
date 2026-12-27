import { expect, it } from 'vitest'
import { documentFiles, mediaFiles } from '../src/saved-files.ts'

it('reports only a confirmed OCR export, retaining unresolved pages', () => {
  const args = { output_path: 'requested.md' }
  const result = JSON.stringify({ output_path: 'saved.md', page_count: 1, partial: true, text: 'private' })
  expect(documentFiles({}, result)).toBeNull()
  expect(documentFiles(args, '{}')).toBeNull()
  expect(documentFiles(args, 'not json')).toBeNull()
  expect(documentFiles(args, result)).toEqual({ savedFiles: ['saved.md'], incomplete: true })
})

it.each([
  { cloud_ocr_pages: 0, pdf_order_check_pages: [17, 18, 19] },
  { cloud_ocr_pages: null },
  { pdf_order_check_pages_count: 5000, pdf_order_check_pages_ranges: '1-5000' },
])('keeps saved files visible while an OCR order needs review (%j)', (processing) => {
  const pages = processing.pdf_order_check_pages_count ?? 19
  const result = { output_path: 'saved.json', page_count: pages, processing }
  const args = { output_path: 'saved.json' }
  const expected = { savedFiles: ['saved.json'], incomplete: true }
  expect(documentFiles(args, JSON.stringify(result))).toEqual(expected)
  expect(documentFiles(args, JSON.stringify({ ...result, partial: false }))).toEqual(expected)
  const header = JSON.stringify({ source_page_count: pages, processed_pages: pages, displayed_pages: 1, ...processing })
  expect(documentFiles({ path: 'report.pdf' }, header + '\nPage text')).toEqual({ savedFiles: [], incomplete: true })
})

it('keeps previews private and ignores order-like text outside the generated header', () => {
  const args = { path: 'report.pdf' }
  const processing = { cloud_ocr_pages: 0, pdf_order_check_pages: [], pdf_order_check_pages_count: 0 }
  const header = JSON.stringify({ source_page_count: 1, processed_pages: 1, displayed_pages: 1, ...processing })
  const body = JSON.stringify({ output_path: 'invented.json', page_count: 1, pdf_order_check_pages: [1] })
  expect(documentFiles(args, header + '\n' + body)).toBeNull()
  expect(documentFiles(args, body)).toBeNull()
  expect(documentFiles(args, '{"source_page_count":1,"processed_pages":1,"cloud_ocr_pages":null}')).toBeNull()
  expect(documentFiles(args, '{"source_page_count":1,"processed_pages":1,"displayed_pages":0,"cloud_ocr_pages":null}'))
    .toEqual({ savedFiles: [], incomplete: true })
  expect(documentFiles(undefined, body)).toBeNull()
  expect(documentFiles({ output_path: 1 }, body)).toBeNull()
  const receipt = JSON.stringify({ output_path: 'saved.json', page_count: 1, processing })
  expect(documentFiles({ output_path: 'saved.json' }, receipt)).toEqual({ savedFiles: ['saved.json'], incomplete: false })
})

it('reports saved media and separates pending work from completed local files', () => {
  const success = { status: 'completed', data: [{ path: 'saved.png', workspace_path: 'saved.png', url: 'private' }] }
  const queued = { status: 'queued', path: 'requested.png' }
  expect(mediaFiles({}, JSON.stringify(success))).toEqual({ savedFiles: ['saved.png'], incomplete: false })
  expect(mediaFiles({}, JSON.stringify(queued))).toEqual({ savedFiles: [], incomplete: true })
  expect(mediaFiles({}, JSON.stringify({ status: 'partial', results: [queued, success, { status: 'failed' }] })))
    .toEqual({ savedFiles: ['saved.png'], incomplete: true })
  expect(mediaFiles({}, '{"status":"completed","data":[{"path":"unconfirmed.png"}]}')).toBeNull()
  expect(mediaFiles({ output_path: 'requested.png' }, 'private')).toBeNull()
})
