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
