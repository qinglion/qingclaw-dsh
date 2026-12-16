/** Bounded, in-memory formatting of unsigned, revision-free DOCX files. @module */
import { Buffer } from 'node:buffer'
import { crc32 } from 'node:zlib'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { unzipSync, zipSync, type Unzipped } from 'fflate'
import { SaxesParser, type SaxesTagNS } from 'saxes'

/** One inclusive range of body paragraphs, optionally narrowed by an explicit paragraph style ID. */
export interface WordFormatRule {
  start?: number
  end?: number
  styleId?: string
  font?: string
  sizePt?: number
  bold?: boolean
  align?: 'left' | 'center' | 'right' | 'both'
  lineSpacing?: number
  beforePt?: number
  afterPt?: number
  firstLineChars?: number
}

/** Validated direct formatting instructions in application order. Omitted properties keep their previous values. */
export interface WordFormatOptions {
  rules?: readonly WordFormatRule[]
  marginsMm?: { top?: number; bottom?: number; left?: number; right?: number }
}

const DOC = 'word/document.xml'
const TYPES = '[Content_Types].xml'
const RELS = '_rels/.rels'
const MAX_FILE = 20 * 1024 * 1024
const MAX_XML = 8 * 1024 * 1024
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const STRICT = 'http://purl.oclc.org/ooxml/wordprocessingml/main'
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types'
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument'
const STRICT_OFFICE = 'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument'

function invalid(reason: string): never {
  throw new ToolArgsError([reason])
}

function bounded(bytes: Uint8Array): Uint8Array {
  if (bytes.length > MAX_FILE) invalid('DOCX exceeds 20 MiB.')
  return bytes
}

// fflate exposes decompressed bytes and sizes but does not check the ZIP checksum.
// Walk the central directory in its filter order, before allocating each entry.
function unpack(input: Uint8Array): Unzipped {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  const end = bytes.lastIndexOf('PK\x05\x06')
  let cursor = bytes.readUInt32LE(end + 16)
  const names = new Set<string>()
  const checksums = new Map<string, number>()
  let expanded = 0
  const files = unzipSync(bytes, {
    filter({ name, size, originalSize }) {
      const key = name.toLowerCase()
      if (names.size >= 4096 || names.has(key) || name.length > 512 || name === '__proto__'
        || /(^|\/)\.{1,2}(\/|$)|^\/|\\|\0/u.test(name)) invalid('Invalid DOCX package entry.')
      names.add(key)
      if (/(^|\/)(?:_xmlsignatures\/|vbaproject\.bin$)/u.test(key)) invalid('Signed documents and macros cannot be formatted.')
      expanded += Math.max(size, originalSize)
      if (expanded > 64 * 1024 * 1024 || (/\.(xml|rels)$/u.test(key) && originalSize > MAX_XML)) invalid('DOCX contents exceed safe limits.')
      const local = bytes.readUInt32LE(cursor + 42)
      if (bytes.readUInt32LE(cursor) !== 0x02014b50 || bytes.readUInt32LE(local) !== 0x04034b50
        || (bytes.readUInt16LE(cursor + 8) & 1) !== 0) invalid('Damaged or encrypted DOCX package.')
      checksums.set(name, bytes.readUInt32LE(cursor + 16))
      cursor += 46 + bytes.readUInt16LE(cursor + 28) + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32)
      return true
    },
  })
  if (cursor !== end || !files[TYPES] || !files[RELS] || !files[DOC]) invalid('Expected a complete DOCX file.')
  for (const [name, data] of Object.entries(files)) {
    if (crc32(data) !== checksums.get(name)) invalid('Damaged DOCX part.')
  }
  return files
}

interface Element {
  name: string
  start: number
  openEnd: number
  closeStart: number
  children: Element[]
  tag: SaxesTagNS
}

const changes = /^(?:ins|del|delText|moveFrom|moveTo|cellIns|cellDel|cellMerge|.*PrChange|tblGridChange|numberingChange)$/u
const revisionRange = /^(?:moveFrom|moveTo|customXml(?:Ins|Del|MoveFrom|MoveTo))Range(?:Start|End)$/u

function protectedWordTag(tag: SaxesTagNS): boolean {
  if (tag.local === 'trackRevisions' || tag.local === 'documentProtection') {
    const attr = tag.local === 'trackRevisions' ? 'val' : 'enforcement'
    const flag = Object.values(tag.attributes).find(item => item.local === attr && item.uri === tag.uri)
    return !['0', 'false', 'off'].includes(flag?.value ?? '')
  }
  return changes.test(tag.local) || revisionRange.test(tag.local)
}

function complexity(count: number, depth: number): void {
  if (count > 150_000 || depth > 64) invalid('DOCX is too complex for direct formatting.')
}

function documentXml(files: Unzipped) {
  let xml = ''
  const roots: Element[] = []
  const found = { contentType: false, relationship: false }
  let count = 0
  let otherNodes = 0
  for (const [file, data] of Object.entries(files)) {
    if (file !== TYPES && !file.endsWith('.rels') && !/^word\/.*\.xml$/u.test(file)) continue
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
    if (file === DOC) xml = source
    const parser = new SaxesParser({ xmlns: true })
    const stack: Element[] = []
    let depth = 0
    parser.on('doctype', () => invalid('Document types are unsupported in DOCX parts.'))
    parser.on('opentag', (tag) => {
      complexity(++count, ++depth)
      const attrs = tag.attributes
      if (file === TYPES && depth === 1 && (tag.local !== 'Types' || tag.uri !== CT)) invalid('Invalid DOCX content types.')
      if (file === RELS && depth === 1 && (tag.local !== 'Relationships' || tag.uri !== REL)) invalid('Invalid DOCX relationships.')
      if (file === TYPES && depth === 2 && tag.uri === CT && tag.local === 'Override' && attrs.PartName?.value === '/' + DOC) {
        if (found.contentType || attrs.ContentType?.value !== 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml') {
          invalid('Expected a single standard DOCX document type.')
        }
        found.contentType = true
      }
      if (file === RELS && depth === 2 && tag.uri === REL && tag.local === 'Relationship'
        && (attrs.Type?.value === OFFICE || attrs.Type?.value === STRICT_OFFICE)) {
        if (found.relationship || attrs.TargetMode?.value === 'External' || attrs.Target?.value.replace(/^\//u, '') !== DOC) {
          invalid('Invalid DOCX main document relationship.')
        }
        found.relationship = true
      }
      if (file.endsWith('.rels') && attrs.Type?.value.includes('/digital-signature/')) invalid('Cannot edit a signed package.')
      const word = tag.uri === WORD || tag.uri === STRICT
      if (word && protectedWordTag(tag)) {
        invalid('Resolve pending Word revisions or remove document protection before formatting a copy.')
      }
      if (file !== DOC) {
        otherNodes++
        return
      }
      if ((word && tag.prefix !== 'w') || (!word && tag.prefix === 'w')) invalid('Unsupported Word namespace prefix.')
      const node: Element = {
        name: tag.name, tag, children: [], start: source.lastIndexOf('<', parser.position - 1),
        openEnd: parser.position, closeStart: parser.position,
      }
      const parent = stack.at(-1)
      if (parent) parent.children.push(node)
      else roots.push(node)
      stack.push(node)
    })
    parser.on('closetag', (tag) => {
      depth--
      const node = stack.pop()
      if (node && !tag.isSelfClosing) node.closeStart = source.lastIndexOf('<', parser.position - 1)
    })
    parser.write(source).close()
  }
  const root = roots[0]
  const bodies = root?.children.filter(node => node.name === 'w:body')
  const body = bodies?.[0]
  if (!found.contentType || !found.relationship || root?.name !== 'w:document' || !body || bodies.length !== 1) {
    invalid('Invalid DOCX document structure.')
  }
  return { xml, body, otherNodes }
}

// Splice only the selected property tags. Coordinates are UTF-16 offsets from
// saxes, so comments, entities, extension elements and run text remain verbatim.
interface Patch { start: number; end: number; text: string }
type Properties = Record<string, string | number | null>
type Changes = Record<string, Properties>

const pOrder = ('pStyle keepNext keepLines pageBreakBefore framePr widowControl numPr suppressLineNumbers pBdr shd tabs suppressAutoHyphens '
  + 'kinsoku wordWrap overflowPunct topLinePunct autoSpaceDE autoSpaceDN bidi adjustRightInd snapToGrid spacing ind contextualSpacing '
  + 'mirrorIndents suppressOverlap jc textDirection textAlignment textboxTightWrap outlineLvl divId cnfStyle rPr sectPr').split(' ')
const rOrder = ('rStyle rFonts b bCs i iCs caps smallCaps strike dstrike outline shadow emboss imprint noProof snapToGrid vanish webHidden '
  + 'color spacing w kern position sz szCs highlight u effect bdr shd fitText vertAlign rtl cs em lang eastAsianLayout specVanish oMath').split(' ')
const sOrder = ('headerReference footerReference footnotePr endnotePr type pgSz pgMar paperSrc pgBorders lnNumType pgNumType cols '
  + 'formProt vAlign noEndnote titlePg textDirection bidi rtlGutter docGrid printerSettings').split(' ')

function attributes(props: Properties): string {
  let output = ''
  for (const [key, value] of Object.entries(props)) {
    if (value === null) continue
    const escaped = String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
    output += ' w:' + key + '="' + escaped + '"'
  }
  return output
}

function child(parent: Element, name: string): Element | undefined {
  const matches = parent.children.filter(node => node.name === name)
  if (matches.length > 1) invalid('Ambiguous duplicate Word property.')
  return matches[0]
}

function update(xml: string, patches: Patch[], parent: Element, container: string, changes: Changes, order: readonly string[]): void {
  const target = parent.name === container ? parent : child(parent, container)
  let create = ''
  for (const [key, props] of Object.entries(changes)) {
    const name = 'w:' + key
    const old = target && child(target, name)
    const attrs = attributes(props)
    if (old) {
      const raw = xml.slice(old.start, old.openEnd)
      const text = raw.replace(/(?<!\s)\s+([^\s=]+)\s*=\s*(?:"[^"]*"|'[^']*')/gu, (all: string, attr: string) =>
        attr.startsWith('w:') && Object.hasOwn(props, attr.slice(2)) ? '' : all)
        .replace(/\/?>$/u, suffix => attrs + suffix)
      patches.push({ start: old.start, end: old.openEnd, text })
    } else {
      const text = '<' + name + attrs + '/>'
      if (!target || target.tag.isSelfClosing) create += text
      else {
        const next = target.children.find(item => item.tag.prefix === 'w' && order.indexOf(item.tag.local) > order.indexOf(key))
        const start = next?.start ?? target.closeStart
        patches.push({ start, end: start, text })
      }
    }
  }
  if (!create) return
  if (!target) create = '<' + container + '>' + create + '</' + container + '>'
  const node = target ?? parent
  if (node.tag.isSelfClosing) {
    patches.push({ start: node.openEnd - 2, end: node.openEnd, text: '>' + create + '</' + node.name + '>' })
  } else patches.push({ start: node.openEnd, end: node.openEnd, text: create })
}

function paragraphChanges(rule: WordFormatRule): Changes {
  const changes: Changes = {}
  const spacing: Properties = {}
  if (rule.beforePt !== undefined) {
    Object.assign(spacing, { before: Math.round(rule.beforePt * 20), beforeLines: null, beforeAutospacing: 0 })
  }
  if (rule.afterPt !== undefined) Object.assign(spacing, { after: Math.round(rule.afterPt * 20), afterLines: null, afterAutospacing: 0 })
  if (rule.lineSpacing !== undefined) Object.assign(spacing, { line: Math.round(rule.lineSpacing * 240), lineRule: 'auto' })
  if (Object.keys(spacing).length) changes.spacing = spacing
  if (rule.firstLineChars !== undefined) {
    changes.ind = { firstLineChars: Math.round(rule.firstLineChars * 100), firstLine: null, hanging: null, hangingChars: null }
  }
  if (rule.align) changes.jc = { val: rule.align }
  return changes
}

function runChanges(rule: WordFormatRule): Changes {
  const changes: Changes = {}
  if (rule.font !== undefined) {
    changes.rFonts = { ascii: rule.font, hAnsi: rule.font, eastAsia: rule.font, asciiTheme: null, hAnsiTheme: null, eastAsiaTheme: null }
  }
  if (rule.bold !== undefined) changes.b = { val: Number(rule.bold) }
  if (rule.sizePt !== undefined) changes.sz = { val: rule.sizePt * 2 }
  return changes
}

function* descendants(node: Element, name: string): Generator<Element> {
  for (const element of node.children) {
    if (element.name === name) yield element
    else yield* descendants(element, name)
  }
}

function applyRules(xml: string, body: Element, patches: Patch[], rules: readonly WordFormatRule[]) {
  if (!rules.length) return { paragraphs: 0, runs: 0 }
  const paragraphs = Array.from(descendants(body, 'w:p'), (node) => {
    const props = child(node, 'w:pPr')
    const styleId = props && child(props, 'w:pStyle')?.tag.attributes['w:val']?.value
    const text = [...descendants(node, 'w:r')].filter(run => run.children.some(item => item.name === 'w:t'))
    return { node, styleId, text }
  })
  const selected = new Map<typeof paragraphs[number], WordFormatRule>()
  for (const rule of rules) {
    const start = rule.start ?? 1
    const end = rule.end ?? paragraphs.length
    if (start < 1 || start > end || end > paragraphs.length) invalid('The requested DOCX paragraph range is unavailable.')
    let matched = false
    const requiresText = Object.keys(runChanges(rule)).length > 0
    const paragraphStyle = Object.keys(paragraphChanges(rule)).length > 0
    for (const p of paragraphs.slice(start - 1, end)) {
      if (rule.styleId !== undefined && rule.styleId !== p.styleId) continue
      if (!paragraphStyle && !p.text.length) continue
      selected.set(p, { ...selected.get(p), ...rule })
      if (!requiresText || p.text.length) matched = true
    }
    if (!matched) invalid('No eligible Word paragraphs match this rule.')
  }
  let runs = 0
  for (const [{ node, text }, rule] of selected) {
    update(xml, patches, node, 'w:pPr', paragraphChanges(rule), pOrder)
    const formatting = runChanges(rule)
    if (!Object.keys(formatting).length) continue
    for (const run of text) {
      update(xml, patches, run, 'w:rPr', formatting, rOrder)
      runs++
    }
  }
  return { paragraphs: selected.size, runs }
}

function margins(patches: Patch[], xml: string, body: Element, values: NonNullable<WordFormatOptions['marginsMm']>): number {
  const sections = body.children.filter(node => node.name === 'w:sectPr')
  for (const p of descendants(body, 'w:p')) {
    const properties = child(p, 'w:pPr')
    const section = properties && child(properties, 'w:sectPr')
    if (section) sections.push(section)
  }
  if (!sections.length) invalid('No Word section is available for margins.')
  for (const section of sections) {
    const pg = child(section, 'w:pgMar')
    const attrs: Properties = pg ? {} : { top: 1440, bottom: 1440, left: 1440, right: 1440, header: 720, footer: 720, gutter: 0 }
    for (const [key, value] of Object.entries(values)) attrs[key] = Math.round(value * 1440 / 25.4)
    const size = child(section, 'w:pgSz')
    const side = (key: string) => Number(attrs[key] ?? pg?.tag.attributes['w:' + key]?.value)
    if (side('left') + side('right') >= Number(size?.tag.attributes['w:w']?.value)
      || side('top') + side('bottom') >= Number(size?.tag.attributes['w:h']?.value)) {
      invalid('The requested margins leave no room for document content.')
    }
    update(xml, patches, section, 'w:sectPr', { pgMar: attrs }, sOrder)
  }
  return sections.length
}

/**
 * Apply a batch to a DOCX copy, preserving all original parts except direct formatting in the main document.
 * @param bytes - complete original DOCX.
 * @param options - validated formatting rules and section margins.
 * @returns the new document and unique target counts.
 * @throws ToolArgsError for damaged, protected, oversized or unsupported inputs and unmatched rules.
 */
export function formatWord(bytes: Uint8Array, options: WordFormatOptions): {
  bytes: Uint8Array
  paragraphs: number
  runs: number
  sections: number
} {
  try {
    const files = unpack(bounded(bytes))
    const { xml, body, otherNodes } = documentXml(files)
    const patches: Patch[] = []
    const counts = applyRules(xml, body, patches, options.rules ?? [])
    const sections = options.marginsMm ? margins(patches, xml, body, options.marginsMm) : 0
    if (!patches.length) invalid('No formatting was requested.')
    const fragments: string[] = []
    let cursor = 0
    for (const { start, end, text } of patches.sort((a, b) => a.start - b.start || a.end - b.end)) {
      fragments.push(xml.slice(cursor, start), text)
      cursor = end
    }
    fragments.push(xml.slice(cursor))
    if (fragments.reduce((sum, part) => sum + Buffer.byteLength(part), 0) > MAX_XML) invalid('Formatted document XML exceeds 8 MiB.')
    // Only document.xml has changed. Validate its new size and structure without
    // retaining another tree or parsing unmodified styles, headers and footers.
    const output = fragments.join('')
    const parser = new SaxesParser({ xmlns: true })
    let count = otherNodes
    let depth = 0
    parser.on('opentag', () => { complexity(++count, ++depth) })
    parser.on('closetag', () => { depth-- })
    parser.write(output).close()
    files[DOC] = Buffer.from(output)
    const result = bounded(zipSync(files, { level: 1 }))
    return { bytes: result, ...counts, sections }
  } catch (error) {
    if (error instanceof ToolArgsError) throw error
    invalid('Unable to parse the DOCX file.')
  }
}
