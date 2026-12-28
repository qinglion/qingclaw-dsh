/** Check both published histories without Git access or a mutable release checkout. */
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadPersistenceHistory, runPersistenceChanges } from './persistence-changes.ts'
import lineages from './persistence-lineages.json' with { type: 'json' }
import { canonicalizeSchema, encodePersistenceSnapshot, schemaDigest } from './persistence-schema-model.ts'
import { parsePersistenceSnapshot } from './persistence-snapshot.ts'

const repository = resolve(import.meta.dirname, '..')
const history = 'docs/persistence-changes'
const archived = 'upstream/dsh-v0.4.0-alpha.2'
const distinct = '2026-11-25-latest-reminder-source'
const integrated = '2026-12-28-qingclaw-image-and-response-metadata'
const suffixes = ['.md', '.zh.md', '.schema.json', '.i18n.yaml']
const temporary: string[] = []

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-lineages-'))
  temporary.push(root)
  return root
}

function checkout(): string {
  const root = temporaryRoot()
  cpSync(join(repository, history), join(root, history), {
    recursive: true, filter: source => !['releases', 'historical-formats'].includes(basename(source)),
  })
  for (const file of ['docs/session-format-status.md', 'docs/session-format-status.zh.md']) cpSync(join(repository, file), join(root, file))
  return root
}

function successor(root: string, args: string[]): string {
  const current = parsePersistenceSnapshot(readFileSync(join(repository, 'docs/persistence-schema.json'), 'utf8'))
  const roots = current.roots.map((item) => {
    if (item.key !== 'event:assistant/message') return item
    const [head, ...rest] = item.schema.nodes
    if (head?.kind !== 'object') throw new Error('expected an assistant event object')
    const field = { name: 'extra', optional: true, type: item.schema.nodes.length }
    const schema = canonicalizeSchema([
      { ...head, properties: [...head.properties, field] }, ...rest, { kind: 'primitive', type: 'string' },
    ], 0)
    return { ...item, schema, digest: schemaDigest(schema) }
  })
  return runPersistenceChanges(args, root, () => ({ ...current, roots }), (_root, inventory) => [
    { path: 'docs/persistence-schema.json', content: encodePersistenceSnapshot(inventory) },
  ])
}

afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('published persistence histories', () => {
  it('checks both published sequences and keeps the integrated roots in one active history', { timeout: 90_000 }, () => {
    const checked = loadPersistenceHistory(checkout())
    const ids = checked.entries.map(entry => entry.record.id)
    expect(ids).toContain(distinct)
    expect(ids).toContain('2026-12-10-environment-change-event')
    expect(ids).toContain('2026-12-13-compaction-summary-request-omissions')
    expect(ids).not.toContain('2026-12-16-browser-screenshot-css-viewport')
    const change = checked.entries.find(entry => entry.record.id === integrated)
    expect(change?.record.changes).toContainEqual(expect.objectContaining({
      root: 'event:assistant/message', previous: '2026-12-15-qingclaw-request-timing',
    }))
    expect(change?.record.changes).toContainEqual(expect.objectContaining({
      root: 'event:user/message', previous: '2026-12-23-qingclaw-guided-continuation',
    }))
  })

  it('appends a draft to the integrated history, completes it and checks the new tip', { timeout: 90_000 }, () => {
    const root = checkout()
    const id = '2026-12-29-assistant-extra'
    writeFileSync(join(root, 'prose.json'), JSON.stringify({
      en: { summary: 'Adds optional metadata.', compatibility: 'Old records omit the field.', verification: 'Read an old message.' },
      zh: { summary: '添加可选元数据。', compatibility: '旧记录没有此字段。', verification: '已读取旧消息。' },
    }))
    successor(root, ['--record', id, '--decision', 'same-version'])
    successor(root, ['--update', id, '--decision', 'same-version', '--prose', 'prose.json'])
    expect(successor(root, ['--check'])).toContain('roots match')
    expect(readFileSync(join(root, history, id + '.md'), 'utf8')).toContain(`previous: "${integrated}"`)
  })

  it('rejects a second successor of an integrated predecessor', { timeout: 90_000 }, () => {
    const root = checkout()
    const fork = '2026-12-29-fork'
    for (const suffix of suffixes) {
      const body = readFileSync(join(root, history, integrated + suffix), 'utf8')
      writeFileSync(join(root, history, fork + suffix), body.replaceAll(integrated, fork))
    }
    expect(() => loadPersistenceHistory(root)).toThrow('forked persistence history')
  })

  it('never overwrites an upstream-only record when appending', { timeout: 90_000 }, () => {
    const root = checkout()
    const id = '2026-12-21-response-identifiers'
    const contents = () => suffixes.map(suffix => readFileSync(join(root, history, id + suffix), 'utf8'))
    const original = contents()
    expect(() => successor(root, ['--record', id, '--decision', 'same-version'])).toThrow('acknowledgement file already exists')
    expect(contents()).toEqual(original)
    expect(existsSync(join(root, 'docs/persistence-schema.json'))).toBe(false)
  })

  it('refuses to rebuild the baseline of a checkout whose published history disappeared', () => {
    const root = temporaryRoot()
    cpSync(join(repository, 'scripts/persistence-lineages.json'), join(root, 'scripts/persistence-lineages.json'))
    expect(() => successor(root, ['--baseline', '2026-12-29-reset'])).toThrow('baseline creation cannot reset history')
    expect(existsSync(join(root, history))).toBe(false)
  })

  it.each(['release', 'upstream'])('checks an independent %s checkout without filtering any entries', { timeout: 90_000 }, (tag) => {
    const root = checkout()
    const dir = join(root, history)
    const extra = tag === 'release' ? lineages.releaseOnly : [...lineages.adopted, ...lineages.upstreamOnly]
    const ids = [...lineages.shared, ...lineages.distinct, ...extra]
    for (const name of readdirSync(dir)) {
      if (name.startsWith('20') && !ids.some(id => name.startsWith(id + '.'))) rmSync(join(dir, name))
    }
    if (tag === 'upstream') {
      for (const suffix of ['.md', '.zh.md', '.schema.json']) cpSync(join(dir, archived, distinct + suffix), join(dir, distinct + suffix))
    }
    rmSync(join(dir, 'upstream'), { recursive: true })
    expect(loadPersistenceHistory(root).entries.map(entry => entry.record.id).sort()).toEqual(ids.sort())
  })

  it('rejects a mixed checkout with neither a manifest nor an archive', () => {
    const root = checkout()
    rmSync(join(root, history, 'upstream'), { recursive: true })
    expect(() => loadPersistenceHistory(root)).toThrow('mixed persistence histories')
  })

  it.each([
    [distinct + '.md', 'dsh-v0.3.0-rc.5-build.1'],
    [join(archived, distinct + '.zh.md'), 'dsh-v0.4.0-alpha.2'],
    ['2026-12-21-response-identifiers.i18n.yaml', 'dsh-v0.4.0-alpha.2'],
    ['2026-12-10-environment-change-event.md', 'dsh-v0.4.0-alpha.2'],
  ])('rejects edits to %s', { timeout: 90_000 }, (relative, tag) => {
    const root = checkout()
    const file = join(root, history, relative)
    writeFileSync(file, readFileSync(file, 'utf8') + '\n')
    expect(() => loadPersistenceHistory(root)).toThrow(`${tag}: published persistence records changed`)
  })

  it('checks the canonical layout of a snapshot even when only the upstream sequence uses it', () => {
    const file = '2026-12-23-max-tokens-lowered-cap.schema.json'
    const root = checkout()
    const path = join(root, history, file)
    writeFileSync(path, readFileSync(path, 'utf8') + '\n')
    expect(() => loadPersistenceHistory(root)).toThrow('schema inventory is not in canonical layout')
  })

  it('checks the pairing at the archived path separately from both original tags', { timeout: 90_000 }, () => {
    const root = checkout()
    const original = readFileSync(join(root, history, distinct + '.i18n.yaml'))
    writeFileSync(join(root, history, archived, distinct + '.i18n.yaml'), original)
    expect(() => loadPersistenceHistory(root)).toThrow('stale archive translation pairing')
  })

  it('rejects a missing archive and unexpected files in it', () => {
    const root = checkout()
    const dir = join(root, history, archived)
    writeFileSync(join(dir, 'unlisted.md'), '')
    expect(() => loadPersistenceHistory(root)).toThrow('upstream persistence archive differs')
    rmSync(dir, { recursive: true })
    expect(() => loadPersistenceHistory(root)).toThrow('upstream persistence archive differs')
  })

  it('refuses to update an accepted terminal record before writing any artifacts', () => {
    const root = checkout()
    const id = '2026-12-10-environment-change-event'
    const current = parsePersistenceSnapshot(readFileSync(join(repository, 'docs/persistence-schema.json'), 'utf8'))
    expect(() => runPersistenceChanges(['--update', id], root, () => current)).toThrow('cannot update a published acknowledgement')
  })
})
