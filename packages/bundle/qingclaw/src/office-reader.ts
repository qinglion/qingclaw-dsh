/** Read bounded Office Open XML text and visual references without unpacking media to disk. @module */
import { posix } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { unzipSync } from 'fflate'
import { SaxesParser } from 'saxes'

const MAX_XML = 8 * 1024 * 1024
const MAX_PREVIEW = 7_500

function isXmlPart(name: string): boolean {
  return /^word\/(?:document|header\d+|footer\d+)\.xml$/u.test(name)
    || /^ppt\/(?:presentation|slides\/slide\d+|notesSlides\/notesSlide\d+)\.xml$/u.test(name)
    || /^xl\/(?:workbook|styles|sharedStrings|worksheets\/sheet\d+|drawings\/drawing\d+)\.xml$/u.test(name)
}

interface Element {
  name: string
  attrs: Record<string, string>
  children: Element[]
  text: string
}

interface Selection {
  readonly sheet?: string
  readonly start?: number
  readonly end?: number
  readonly offset?: number
}

function invalid(message: string): never {
  throw new HarnessError(message, 'OFFICE_INVALID_DOCUMENT')
}

function parseXml(bytes: Uint8Array): Element {
  const parser = new SaxesParser({ xmlns: false })
  const root: Element = { name: '', attrs: {}, children: [], text: '' }
  const stack = [root]
  let nodes = 0
  const current = (): Element => stack.at(-1) ?? invalid('Unexpected Office XML end tag.')
  parser.on('doctype', () => invalid('Office XML must not include a document type.'))
  parser.on('opentag', (tag) => {
    if (++nodes > 150_000 || stack.length > 64) invalid('Office XML is too complex. Use the Office skill with Python.')
    const node: Element = { name: tag.name.slice(tag.name.lastIndexOf(':') + 1), attrs: tag.attributes, children: [], text: '' }
    current().children.push(node)
    stack.push(node)
  })
  parser.on('closetag', () => { stack.pop() })
  const text = (value: string): void => { current().text += value }
  parser.on('text', text)
  parser.on('cdata', text)
  parser.write(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).close()
  return root.children[0] ?? invalid('Empty Office XML part.')
}

function* descendants(root: Element, name: string): Generator<Element> {
  for (const child of root.children) {
    if (child.name === name) yield child
    else yield* descendants(child, name)
  }
}

function content(node: Element): string {
  return Array.from(descendants(node, 't'), t => t.text).join('')
}

function archive(bytes: Uint8Array) {
  let total = 0
  const names = new Set<string>()
  const parts = unzipSync(bytes, {
    filter({ name, size, originalSize }) {
      if (names.size >= 4096 || names.has(name) || name.length > 512 || /(^|\/)\.\.(\/|$)|^\/|\\/u.test(name)) {
        invalid('Unexpected or excessive Office archive entries.')
      }
      names.add(name)
      const source = name.endsWith('.rels') && name.includes('/_rels/') ? name.slice(0, -5).replace('/_rels/', '/') : name
      if (!isXmlPart(source)) return false
      total += Math.max(size, originalSize)
      if (total > MAX_XML) invalid('Office text and structure exceed 8 MiB. Use the Office skill with Python.')
      return true
    },
  })
  function xml(path: string, expected: string): Element {
    const entry = parts[path]
    if (!entry) invalid('An Office document part is missing. Check the source or use document_convert.')
    const root = parseXml(entry)
    if (root.name !== expected) invalid('Unexpected Office document structure.')
    return root
  }
  function links(path: string): Map<string, string> {
    const file = posix.join(posix.dirname(path), '_rels', posix.basename(path) + '.rels')
    const result = new Map<string, string>()
    if (parts[file]) {
      for (const { attrs } of xml(file, 'Relationships').children) {
        const { Id, Target, TargetMode } = attrs
        if (!Id || !Target || TargetMode === 'External' || Target.length > 512) continue
        const part = posix.normalize(posix.join(posix.dirname(path), Target))
        const target = Target.startsWith('/') ? Target.slice(1) : part
        if (isXmlPart(target)) result.set(Id, target)
      }
    }
    return result
  }
  return { xml, links, parts }
}

type Archive = ReturnType<typeof archive>

function paragraph(node: Element): string {
  const runs: string[] = []
  function visit(item: Element): void {
    switch (item.name) {
      case 't': runs.push(item.text); break
      case 'tab': runs.push('\t'); break
      case 'br': runs.push('\n'); break
      case 'blip': case 'imagedata': runs.push('[image]'); break
      case 'chart': runs.push('[chart]'); break
      default: item.children.forEach(visit)
    }
  }
  visit(node)
  return runs.join('')
}

interface Unit {
  index: number
  value: string
}

function* word(doc: Archive): Generator<Unit> {
  const body = 'word/document.xml'
  const sections = new Set([body, ...Array.from(doc.links(body).values()).filter(p => /^word\/(?:header|footer)\d+\.xml$/u.test(p))])
  let index = 0
  for (const file of sections) {
    const part = posix.basename(file, '.xml')
    let section = 'document'
    if (file !== body) section = part.startsWith('header') ? 'hdr' : 'ftr'
    for (const p of descendants(doc.xml(file, section), 'p')) yield { index: ++index, value: part + ' ' + paragraph(p) }
  }
}

function* slides(doc: Archive): Generator<Unit> {
  const file = 'ppt/presentation.xml'
  const links = doc.links(file)
  const seen = new Set<string>()
  let index = 0
  for (const slide of descendants(doc.xml(file, 'presentation'), 'sldId')) {
    const path = links.get(slide.attrs['r:id'] ?? '')
    if (!path?.startsWith('ppt/slides/') || seen.has(path)) invalid('Invalid presentation slide reference.')
    seen.add(path)
    const root = doc.xml(path, 'sld')
    const text = Array.from(descendants(root, 'p'), paragraph)
    for (const node of descendants(root, 'blip')) text.push('[image ' + (node.attrs['r:embed'] ?? 'linked') + ']')
    for (const _chart of descendants(root, 'chart')) text.push('[chart]')
    const notes = Array.from(doc.links(path).values()).find(p => p.startsWith('ppt/notesSlides/'))
    if (notes) {
      if (seen.has(notes)) invalid('Duplicate slide notes reference.')
      seen.add(notes)
      text.push('Notes: ' + Array.from(descendants(doc.xml(notes, 'notes'), 'p'), paragraph).join('\n'))
    }
    yield { index: ++index, value: text.filter(Boolean).join('\n') }
  }
}

function spreadsheet(doc: Archive, requested?: string) {
  const file = 'xl/workbook.xml'
  const sheets = Array.from(descendants(doc.xml(file, 'workbook'), 'sheet'), ({ attrs }) => ({
    name: attrs.name, state: attrs.state ?? 'visible', id: attrs['r:id'],
  }))
  const selected = sheets.find(sheet => requested === undefined ? sheet.state === 'visible' : sheet.name === requested)
  if (!selected?.name || !selected.id) throw new ToolArgsError(['Specify an existing sheet by exact name.'])
  const path = doc.links(file).get(selected.id)
  if (!path?.startsWith('xl/worksheets/')) invalid('Invalid worksheet reference.')
  const sheet = doc.xml(path, 'worksheet')
  const shared = doc.parts['xl/sharedStrings.xml']
    ? Array.from(descendants(doc.xml('xl/sharedStrings.xml', 'sst'), 'si'), content) : []
  const styles = doc.parts['xl/styles.xml'] ? doc.xml('xl/styles.xml', 'styleSheet') : undefined
  const formats = styles?.children.find(n => n.name === 'cellXfs')?.children
  const drawings = new Map<number, string[]>()
  for (const image of new Set(doc.links(path).values())) {
    if (!image.startsWith('xl/drawings/')) continue
    for (const anchor of doc.xml(image, 'wsDr').children) {
      const from = anchor.children.find(n => n.name === 'from')
      const row = Number(from?.children.find(n => n.name === 'row')?.text ?? 0) + 1
      const col = Number(from?.children.find(n => n.name === 'col')?.text ?? 0) + 1
      if (!Number.isInteger(row) || row < 1 || row > 1_048_576 || !Number.isInteger(col) || col < 1 || col > 16_384) {
        invalid('Invalid worksheet drawing coordinates.')
      }
      const list = drawings.get(row) ?? []
      list.push(from ? '[drawing column ' + String(col) + ']' : '[unanchored drawing]')
      drawings.set(row, list)
    }
  }
  function cellText(cell: Element): string {
    const f = cell.children.find(n => n.name === 'f')
    const v = cell.children.find(n => n.name === 'v')?.text
    let value = v ?? ''
    if (cell.attrs.t === 'inlineStr') value = content(cell)
    if (cell.attrs.t === 's') value = shared[Number(v)] ?? invalid('Missing spreadsheet string.')
    if (f) value = '=' + (f.text || '[shared formula]') + ' [cached ' + (value || 'missing') + ']'
    const fmt = formats?.[Number(cell.attrs.s)]?.attrs.numFmtId
    if (fmt === '9' || fmt === '10') value += ' [percent]'
    return (cell.attrs.r ?? '?') + ' ' + value
  }
  function* rows(): Generator<Unit> {
    const data = new Map<number, Element>()
    let index = 0
    for (const row of descendants(sheet, 'row')) {
      const n = Number(row.attrs.r ?? index + 1)
      if (!Number.isSafeInteger(n) || n <= index || n > 1_048_576) invalid('Invalid worksheet row number.')
      data.set(n, row)
      index = n
    }
    for (const row of Array.from(new Set([...data.keys(), ...drawings.keys()])).sort((a, b) => a - b)) {
      const node = data.get(row)
      let value = node?.attrs.hidden === '1' || node?.attrs.hidden === 'true' ? '[hidden row] ' : ''
      for (const cell of node?.children ?? []) {
        if (cell.name === 'c') value += cellText(cell) + '\t'
        if (value.length > MAX_XML) invalid('Worksheet row too large. Read a narrower range with Python.')
      }
      yield { index: row, value: value + (drawings.get(row) ?? []).join(' ') }
    }
  }
  return {
    header: { sheet: selected.name, sheets: sheets.map(({ name, state }) => ({ name, state })) },
    units: rows(),
  }
}

/** Page one cached Word preview for calls recorded before unified document reads.
 * @param paragraphs - ordered original Word paragraphs with section labels.
 * @param selection - legacy paragraph and UTF-16 continuation offsets.
 * @returns the same bounded response as the original office_read tool.
 */
export function wordParagraphs(paragraphs: readonly string[], selection: Selection): string {
  function* items(): Generator<Unit> {
    for (const [i, value] of paragraphs.entries()) yield { index: i + 1, value }
  }
  return preview(items(), { unit: 'paragraph' }, selection)
}

function preview(units: Generator<Unit>, header: object, selection: Selection): string {
  const { start = 1, end = Number.MAX_SAFE_INTEGER, offset = 0 } = selection
  const first = JSON.stringify(header) + '\n'
  if (first.length > 2_000) invalid('The workbook has too many sheets for this preview. Use Python to list the sheets.')
  let body = ''
  let next: { start: number; offset: number } | undefined
  for (const { index, value } of units) {
    if (index < start) continue
    if (offset && !body && index !== start) throw new ToolArgsError(['offset requires an existing start entry.'])
    if (index > end) break
    const skip = index === start ? offset : 0
    if (skip && skip >= value.length) throw new ToolArgsError(['offset exceeds this entry.'])
    const line = String(index) + ' ' + value.slice(skip)
    const room = MAX_PREVIEW - first.length - body.length - 100
    if (line.length > room) {
      next = { start: index, offset: 0 }
      if (body === '') {
        let limit = room - String(index).length - 1
        if (/[\uD800-\uDBFF]/u.test(value.charAt(skip + limit - 1))) limit--
        body = String(index) + ' ' + value.slice(skip, skip + limit) + '\n'
        next.offset = skip + limit
      }
      break
    }
    body += line + '\n'
  }
  if (offset && !body) throw new ToolArgsError(['offset requires an existing start entry.'])
  return first + body + JSON.stringify({ truncated: !!next, next, emptyRange: body === '' })
}

/**
 * Preview structure and text in the requested paragraph, slide or worksheet row interval.
 * @param bytes - authorized Office data, including the original ZIP header.
 * @param ext - lower-case extension including its leading dot.
 * @param selection - one-based inclusive range, optional sheet and continuation offset.
 * @returns bounded text with an explicit continuation for an incomplete range.
 */
export function readOffice(bytes: Uint8Array, ext: string, selection: Selection): string {
  try {
    const doc = archive(bytes)
    if (ext === '.xlsx') {
      const { units, header } = spreadsheet(doc, selection.sheet)
      return preview(units, { unit: 'row', ...header }, selection)
    }
    if (ext === '.pptx') return preview(slides(doc), { unit: 'slide' }, selection)
    return preview(word(doc), { unit: 'paragraph' }, selection)
  } catch (error) {
    if (error instanceof HarnessError) throw error
    throw new HarnessError('Could not read Office XML. Check the file or convert a copy with document_convert.', 'OFFICE_INVALID_DOCUMENT', { cause: error })
  }
}
