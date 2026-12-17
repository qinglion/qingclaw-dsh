/** Stream Word XML into a Markdown view and an ordered index of original, unexpanded pictures. @module */
import { posix } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { SaxesParser, type SaxesTagNS } from 'saxes'
import type { Entry } from 'yauzl'
import { openWordArchive, wordPart, type WordSource } from './word-preview-archive.ts'

export type { WordSource } from './word-preview-archive.ts'

/** One occurrence in reading order. Repeated references retain individual positions. */
export interface WordImage {
  id: number
  part: string
  size: number
  /** Read only the referenced embedded picture through a freshly authorized source for this version. */
  read(source: WordSource): Promise<Uint8Array>
}

/** Markdown lines for read, legacy paragraph values for office_read, and a separate picture index. */
export interface WordPreview {
  lines: string[]
  paragraphs: string[]
  images: WordImage[]
  /** Non-whitespace body characters, excluding generated identifiers and image placeholders. */
  textLength: number
}

const MAIN = 'word/document.xml'
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const STRICT = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
type Attributes = SaxesTagNS['attributes']
type Archive = Awaited<ReturnType<typeof openWordArchive>>

function invalid(message: string): never {
  throw new HarnessError(message, 'OFFICE_INVALID_DOCUMENT')
}

function picture(id: number, entry: Entry | undefined): WordImage {
  return {
    id, part: entry?.fileName ?? '', size: entry?.uncompressedSize ?? 0,
    async read(source) {
      if (!entry) invalid('This image is external or missing. Inspect the original Word file.')
      if (Math.max(entry.uncompressedSize, entry.compressedSize) > 64 * 1024 * 1024) invalid('This picture is too large to decode safely.')
      const { zip, entries } = await openWordArchive(source, undefined, entry)
      try {
        const selected = entries.get(entry.fileName)
        if (!selected || selected.compressedSize > 64 * 1024 * 1024
          || selected.crc32 !== entry.crc32 || selected.uncompressedSize !== entry.uncompressedSize) {
          invalid('The embedded picture changed. Read the Word document again.')
        }
        const data = new Uint8Array(selected.uncompressedSize)
        let offset = 0
        for await (const chunk of wordPart(zip, selected)) {
          data.set(chunk, offset)
          offset += chunk.length
        }
        return data
      } finally {
        zip.close()
      }
    },
  }
}

interface Visitor {
  open(name: string, attrs: Attributes): void
  close?(name: string): void
  text?(value: string): void
}

// DrawingML reuses p, r, tbl, tc and tr. Only Word paragraphs can receive word_format IDs.
function elementName(tag: SaxesTagNS): string {
  if (!tag.uri || tag.uri === WORD || tag.uri === STRICT) return tag.local
  switch (tag.local) {
    case 'p': return 'drawingParagraph'
    case 'r': case 'tbl': case 'tr': case 'tc': case 'pStyle': case 'outlineLvl': case 'b': return ''
    default: return tag.local
  }
}

// Bound only the expanded parts we actually parse. Media size does not count towards the XML budget.
class WordXml {
  private remaining = 96 * 1024 * 1024
  private visible = 24 * 1024 * 1024

  account(length: number): void {
    this.visible -= length
    if (this.visible < 0) invalid('The expanded Word preview is too large. Split the document into smaller sections.')
  }

  constructor(readonly archive: Archive, private readonly signal?: AbortSignal) {}

  async parse(path: string, root: string, visitor: Visitor) {
    const entry = this.archive.entries.get(path)
    if (!entry) invalid('A Word document part is missing. Save a new DOCX copy and try again.')
    this.remaining -= Math.max(entry.uncompressedSize, entry.compressedSize)
    if (this.remaining < 0) invalid('Too much expanded Word XML. Split the document into smaller sections.')
    const parser = new SaxesParser({
      xmlns: true,
      // Some exporters omit namespace declarations in self-contained fragments.
      resolvePrefix(prefix: string) {
        if (!prefix) return undefined
        return prefix === 'w' ? WORD : 'urn:' + prefix
      },
    })
    let depth = 0
    let readingText = false
    parser.on('doctype', () => invalid('Word XML must not include a document type.'))
    parser.on('opentag', (tag) => {
      const name = elementName(tag)
      if (!depth && name !== root) invalid('Unexpected Word document structure.')
      if (++depth > 96) invalid('Word XML is nested too deeply.')
      readingText = name === 't'
      visitor.open(name, tag.attributes)
    })
    parser.on('closetag', (tag) => {
      readingText = false
      visitor.close?.(elementName(tag))
      depth--
    })
    function text(value: string) {
      if (readingText) visitor.text?.(value)
    }
    parser.on('text', text)
    parser.on('cdata', text)
    const decoder = new TextDecoder('utf-8', { fatal: true })
    for await (const chunk of wordPart(this.archive.zip, entry, this.signal)) parser.write(decoder.decode(chunk, { stream: true }))
    parser.write(decoder.decode()).close()
  }

  async relationships(file: string) {
    const path = 'word/_rels/' + posix.basename(file) + '.rels'
    const links = new Map<string, string>()
    if (!this.archive.entries.has(path)) return links
    await this.parse(path, 'Relationships', {
      open(name, attrs) {
        const id = attrs.Id?.value
        const path = attrs.Target?.value
        if (name !== 'Relationship' || !id || !path || attrs.TargetMode?.value === 'External' || path.length > 512) return
        if (links.size >= 65_536) invalid('Too many Word relationships.')
        if (links.has(id)) invalid('Duplicate Word relationship.')
        links.set(id, path.startsWith('/') ? path.slice(1) : posix.join('word', path))
      },
    })
    return links
  }
}

function headingLevel(style: string): number {
  const match = /^(?:heading|标题)\s*([1-9])$/iu.exec(style)
  return match ? Number(match[1]) : 0
}

async function headingStyles(xml: WordXml) {
  const styles = new Map<string, number>()
  const file = 'word/styles.xml'
  if (!xml.archive.entries.has(file)) return styles
  let id = ''
  await xml.parse(file, 'styles', {
    open(name, attrs) {
      if (name === 'style') id = attrs['w:styleId']?.value ?? ''
      if (!id) return
      const value = attrs['w:val']?.value ?? ''
      if (name === 'name' && headingLevel(value)) styles.set(id, headingLevel(value))
      if (name === 'outlineLvl' && /^[0-8]$/u.test(value)) styles.set(id, Number(value) + 1)
    },
    close(name) { if (name === 'style') id = '' },
  })
  return styles
}

class Paragraph {
  raw = ''
  markdown = ''
  style = ''
  level = 0
  list = ''
  indent = 0
  bold = false

  add(value: string, rendered = value) {
    this.raw += value
    this.markdown += rendered
  }

  render(label: string): string {
    const value = label + (this.markdown ? ' ' + this.markdown : '')
    const level = this.level || headingLevel(this.style)
    if (level) return '#'.repeat(Math.min(level, 6)) + ' ' + value
    if (this.list || /^list(?:bullet|number)/iu.test(this.style)) {
      const marker = /^listnumber/iu.test(this.style) ? '1. ' : '- '
      return '  '.repeat(this.indent) + marker + value
    }
    return value
  }
}

interface Table {
  header: boolean
  cells: string[]
  span: number
}

interface SectionReferences {
  hasSections: boolean
  targets: Set<string>
}

function section(
  xml: WordXml, file: string, links: Map<string, string>, styles: Map<string, number>,
  result: WordPreview, refs?: SectionReferences,
): Visitor {
  const body = file === MAIN
  const detached = !body && refs?.hasSections && !refs.targets.has(file)
  const part = posix.basename(file, '.xml') + (detached ? ':未引用' : '')
  const tables: Table[] = []
  const notes = part === 'footnotes' || part === 'endnotes'
  let label = '[' + part + ']'
  let separator = false
  let p: Paragraph | undefined
  let nesting = 0
  let drawing: Paragraph | undefined
  function append(line: string, tableIndex = tables.length - 1) {
    const table = tables[tableIndex]
    if (!table?.cells.length) {
      xml.account(line.length + 1)
      for (const item of line.split(/\r\n?|\n/u, 300_001 - result.lines.length)) {
        if (result.lines.length >= 300_000) invalid('Too many Word lines.')
        result.lines.push(item)
      }
      return
    }
    const index = table.cells.length - 1
    const previous = table.cells[index]
    table.cells[index] = (previous ? previous + '<br>' : '') + line.replaceAll('|', '\\|').replace(/\r\n?|\n/gu, '<br>')
  }
  return {
    open(name, attrs) {
      if (body && refs) {
        if (name === 'sectPr') refs.hasSections = true
        if (name === 'headerReference' || name === 'footerReference') {
          const target = links.get(attrs['r:id']?.value ?? '')
          if (target) refs.targets.add(target)
        }
      }
      if (notes && (name === 'footnote' || name === 'endnote')) {
        const kind = attrs['w:type']?.value
        separator = kind !== undefined && kind !== 'normal'
        label = '[' + name + ':' + (attrs['w:id']?.value ?? '?') + ']'
      }
      if (separator) return
      if (name === 'p' && nesting++ === 0) p = new Paragraph()
      if (name === 'drawingParagraph' && !p) drawing = new Paragraph()
      if (name === 'blip' || name === 'imagedata') {
        const ref = attrs['r:embed']?.value ?? attrs['r:id']?.value ?? attrs['o:relid']?.value ?? ''
        const target = links.get(ref) ?? ''
        const embedded = /^word\/media\/[^/]+$/u.test(target) ? xml.archive.entries.get(target) : undefined
        if (result.images.length >= 65_536) invalid('Too many Word picture references.')
        const id = result.images.push(picture(result.images.length + 1, embedded))
        const label = '[IMG-' + String(id).padStart(3, '0') + ']'
        if (p) p.add('[image]', label)
        else if (drawing) drawing.add('[image]', label)
        else append(label)
      }
      const value = attrs['w:val']?.value ?? attrs.val?.value ?? ''
      if (!p) {
        if (name === 'tbl') tables.push({ header: true, cells: [], span: 1 })
        const table = tables.at(-1)
        if (table && name === 'tc') table.cells.push('')
        if (table && name === 'gridSpan' && /^[1-9]\d?$/u.test(value)) table.span = Number(value)
        return
      }
      switch (name) {
        case 'pStyle': p.style = value; p.level = styles.get(value) ?? 0; break
        case 'outlineLvl': if (/^[0-8]$/u.test(value)) p.level = Number(value) + 1; break
        case 'numId': if (value !== '0') p.list = value; break
        case 'ilvl': if (/^[0-8]$/u.test(value)) p.indent = Number(value); break
        case 'b': p.bold = !/^(0|false|off)$/u.test(value); break
        case 'br': case 'cr': p.add('\n'); break
        // A tab stop has a w:val alignment. Only inline tabs contribute text.
        case 'tab': if (!value) p.add('\t'); break
        case 'footnoteReference': case 'endnoteReference':
          p.add('[' + name.replace('Reference', '') + ':' + (attrs['w:id']?.value ?? '?') + ']')
          break
        case 'chart': p.add('[chart]'); break
      }
    },
    text(value) {
      const current = p ?? drawing
      if (!current) return
      current.add(value, current.bold && value.trim() ? '**' + value + '**' : value)
      if (body) result.textLength += value.replace(/\s+/gu, '').length
    },
    close(name) {
      if (separator) {
        if (name === 'footnote' || name === 'endnote') separator = false
        return
      }
      if (name === 'drawingParagraph' && drawing) {
        if (drawing.markdown) append(drawing.render('[drawing]'))
        drawing = undefined
      }
      if (name === 'r' && p) p.bold = false
      if (name === 'p' && --nesting === 0 && p) {
        if (result.paragraphs.length >= 250_000) invalid('Too many Word paragraphs.')
        const number = result.paragraphs.push(part + ' ' + p.raw)
        append(p.render(body ? '[P' + String(number) + ']' : label))
        p = undefined
      }
      const table = tables.at(-1)
      if (p || !table) return
      if (name === 'tc') {
        if (table.cells.length + table.span > 2048) invalid('Too many columns in a Word table.')
        for (let index = 1; index < table.span; index++) table.cells.push('')
        table.span = 1
      }
      if (name === 'tr') {
        const columns = table.cells.length
        const row = '| ' + table.cells.join(' | ') + ' |'
        table.cells = []
        append(row, tables.length - 2)
        if (table.header) {
          append('|' + ' --- |'.repeat(columns), tables.length - 2)
          table.header = false
        }
      }
      if (name === 'tbl') tables.pop()
    },
  }
}

/**
 * Build an ordered, text-only preview. No image stream is opened until a caller selects a picture.
 * @param source - one file version accessible via bounded byte ranges.
 * @param signal - cancellation for this parse only. Cached image references retain no reader or signal.
 * @returns Markdown lines and original paragraph and picture indices.
 */
export async function parseWordPreview(source: WordSource, signal?: AbortSignal): Promise<WordPreview> {
  const archive = await openWordArchive(source, signal)
  try {
    const xml = new WordXml(archive, signal)
    const styles = await headingStyles(xml)
    const links = await xml.relationships(MAIN)
    const result: WordPreview = { lines: [], paragraphs: [], images: [], textLength: 0 }
    const refs: SectionReferences = { hasSections: false, targets: new Set() }
    await xml.parse(MAIN, 'document', section(xml, MAIN, links, styles, result, refs))
    const parts = new Set(links.values())
    for (const file of parts) {
      if (!/^word\/(?:header|footer)\d+\.xml$/u.test(file)) continue
      const root = file.startsWith('word/header') ? 'hdr' : 'ftr'
      await xml.parse(file, root, section(xml, file, await xml.relationships(file), styles, result, refs))
    }
    // Preserve all existing paragraph numbers. Append referenced note parts after headers and footers.
    for (const root of ['footnotes', 'endnotes']) {
      const file = 'word/' + root + '.xml'
      if (!parts.has(file)) continue
      await xml.parse(file, root, section(xml, file, await xml.relationships(file), styles, result))
    }
    return result
  } catch (cause) {
    signal?.throwIfAborted()
    if (cause instanceof HarnessError) throw cause
    throw new HarnessError('Could not read the Word XML. Save a new DOCX copy and try again.', 'OFFICE_INVALID_DOCUMENT', { cause })
  } finally {
    archive.zip.close()
  }
}
