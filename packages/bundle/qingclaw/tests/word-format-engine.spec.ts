/** DOCX direct formatting, byte preservation and rejection of unsafe sources. */
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { readOffice } from '../src/office-reader.ts'
import { formatWord, type WordFormatOptions } from '../src/word-format-engine.ts'

const w = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'
const doc = 'word/document.xml'
const types = '[Content_Types].xml'
const rels = '_rels/.rels'
const typesRoot = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
const relsRoot = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
const main = '<Override PartName="/word/document.xml" ContentType="' + type + '"/>'
const link = '<Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
  + 'Target="word/document.xml"/>'
const title = '<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>合同</w:t></w:r></w:p>'
const table = '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>金额</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
const section = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:cols w:num="2"/></w:sectPr>'
const pic = '<w:r><w:drawing><a:blip r:embed="r5"/></w:drawing></w:r>'
const header = '<w:hdr xmlns:w="' + w + '"><w:p><w:r><w:t>页眉</w:t></w:r></w:p></w:hdr>'
const styles = '<w:styles xmlns:w="' + w + '"><w:style w:type="paragraph" w:styleId="Title"/></w:styles>'
const options: WordFormatOptions = { rules: [{ align: 'left' }] }
function wrap(body: string) {
  return '<?xml version="1.0" encoding="UTF-8"?>\r\n<w:document xmlns:w="' + w + '" xmlns:a="urn:drawing" xmlns:r="urn:rel" '
    + 'xmlns:x="urn:extension"><w:body>' + body + '</w:body></w:document>'
}

function archive(body = title, other: Record<string, string> = {}) {
  const xml = {
    [types]: typesRoot + main + '</Types>',
    [rels]: relsRoot + link + '</Relationships>',
    [doc]: wrap(body),
    'word/header1.xml': header,
    'word/styles.xml': styles,
    'word/_rels/document.xml.rels': '<Relationships><Relationship Id="r2" Target="header1.xml"/></Relationships>',
    'customXml/unused.xml': '<extra>自定义</extra>',
    ...other,
  }
  return zipSync({
    ...Object.fromEntries(Object.entries(xml).map(([key, content]) => [key, strToU8(content)])),
    'word/media/logo.png': new Uint8Array([0, 255, 142, 13, 60, 1]),
  })
}

function bodyOf(bytes: Uint8Array) {
  return strFromU8(unzipSync(bytes)[doc]!)
}

describe('DOCX direct formatting', () => {
  it('matches the reader indexes, overlays rules and retains unrelated bytes and in-run content', () => {
    const text = '<w:t xml:space="preserve"> 金额🪁 &amp; 1&#x30;元</w:t>'
    const first = '<w:r><w:rPr><w:rStyle w:val="Title"/><w:i/><w:u w:val="single"/></w:rPr>' + text + '</w:r>'
    const hyperlink = '<w:hyperlink r:id="r6"><w:r><w:t>附录</w:t></w:r></w:hyperlink>'
    const tail = '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>PAGE</w:instrText></w:r>'
    const p = '<w:p w:rsidR="FF000001"><!--preserve-->' + first + pic + hyperlink + tail + '</w:p>'
    const original = archive(title + p + table + section)
    const saved = original.slice()
    const result = formatWord(original, { rules: [
      { start: 2, end: 3, font: 'A&B "甲"<', sizePt: 12, bold: false, lineSpacing: 1.5, align: 'both' },
      { start: 2, end: 2, bold: true, sizePt: 10.5, firstLineChars: 2, beforePt: 0, afterPt: 6 },
    ] })
    expect(result).toMatchObject({ paragraphs: 2, runs: 3, sections: 0 })
    expect(original).toEqual(saved)
    expect(readOffice(result.bytes, '.docx', {})).toEqual(readOffice(original, '.docx', {}))
    expect(readOffice(result.bytes, '.docx', {})).toContain('3 document 金额\n4 header1 页眉')
    const out = unzipSync(result.bytes)
    for (const [name, part] of Object.entries(unzipSync(original))) if (name !== doc) expect(out[name]).toEqual(part)
    const xml = bodyOf(result.bytes)
    for (const unchanged of [title, text, pic, tail, section, '<!--preserve-->', '<w:hyperlink r:id="r6">']) expect(xml).toContain(unchanged)
    expect(xml).toContain('<w:spacing w:before="0" w:beforeAutospacing="0" w:after="120" w:afterAutospacing="0" w:line="360" w:lineRule="auto"/>')
    expect(xml).toContain('<w:ind w:firstLineChars="200"/><w:jc w:val="both"/>')
    expect(xml).toContain('<w:rStyle w:val="Title"/><w:rFonts')
    expect(xml).toContain('<w:b w:val="1"/><w:i/><w:sz w:val="21"/><w:u')
    expect(xml).toContain('<w:b w:val="0"/><w:sz w:val="24"/>')
    for (const font of ['ascii', 'hAnsi', 'eastAsia']) expect(xml).toContain('w:' + font + '="A&amp;B &quot;甲&quot;&lt;"')
  })

  it('keeps unknown attributes and clears conflicting direct values without changing the style definition', () => {
    const source = archive('<w:p><w:pPr><w:pStyle w:val="Title"/><w:spacing w:afterLines="2" w:before="100" w:lineRule="exact"/>'
      + '<w:ind w:left="20" w:firstLine="5" w:hanging="240" w:hangingChars="120"/><w:jc w:val="left"/></w:pPr>'
      + '<w:r><w:rPr><w:rFonts w:asciiTheme="minorAscii" w:hAnsiTheme="majorHAnsi" w:eastAsiaTheme="majorEastAsia" '
      + 'x:custom=\'w:ascii="untouched"\' w:cs="Arabic"/><w:b/><w:sz w:val="20"></w:sz></w:rPr><w:t>T</w:t></w:r></w:p>' + table)
    const request: WordFormatOptions = { rules: [{
      styleId: 'Title', align: 'center', lineSpacing: 2, afterPt: 4, firstLineChars: 0, font: '宋体', bold: false, sizePt: 14,
    }] }
    const result = formatWord(source, request)
    expect(result).toMatchObject({ paragraphs: 1, runs: 1 })
    const xml = bodyOf(result.bytes)
    expect(xml).toContain('w:before="100" w:after="80"')
    expect(xml).toContain('w:line="480" w:lineRule="auto"')
    expect(xml).toContain('w:left="20" w:firstLineChars="0"')
    expect(xml).toContain('<w:jc w:val="center"/>')
    expect(xml).toContain('x:custom=\'w:ascii="untouched"\' w:cs="Arabic"')
    expect(xml).toContain('<w:b w:val="0"/><w:sz w:val="28"></w:sz>')
    expect(xml).not.toMatch(/Theme=|w:firstLine=|w:hanging|w:afterLines=/u)
    expect(xml).toContain(table)
    expect(bodyOf(formatWord(result.bytes, request).bytes)).toBe(xml)
  })

  it('counts sections once and retains the non-targeted margins and adjacent XML', () => {
    const first = '<w:p><w:pPr><w:sectPr><w:pgMar w:top="0" w:left="567" w:bottom="1200" w:right="30" '
      + 'w:header="100" w:footer="240" w:gutter="20"/></w:sectPr></w:pPr></w:p>'
    const result = formatWord(archive(first + section), { marginsMm: { left: 25.4, bottom: 10 } })
    expect(result).toMatchObject({ paragraphs: 0, runs: 0, sections: 2 })
    const xml = bodyOf(result.bytes)
    expect(xml).toContain('w:top="0" w:right="30" w:header="100" w:footer="240" w:gutter="20" w:left="1440" w:bottom="567"')
    expect(xml).toContain('w:top="1440" w:bottom="567" w:left="1440" w:right="1440" w:header="720"')
    expect(xml).toContain('w:gutter="0"/><w:cols')
  })

  it('expands empty elements, including paragraph marks, and skips non-text runs', () => {
    const formatted = formatWord(archive('<w:p/><w:p><w:pPr/>' + pic + '<w:r><w:rPr/><w:t>X</w:t></w:r></w:p><w:sectPr/>'),
      { rules: [{ align: 'right' }, { sizePt: 11 }], marginsMm: { top: 8 } })
    const xml = bodyOf(formatted.bytes)
    expect(formatted).toMatchObject({ paragraphs: 2, runs: 1, sections: 1 })
    expect(xml).toContain('<w:p><w:pPr><w:jc w:val="right"/></w:pPr></w:p>')
    expect(xml).toContain('<w:rPr><w:sz w:val="22"/></w:rPr>')
    expect(xml).toContain(pic)
    expect(xml).toContain('<w:sectPr><w:pgMar w:top="454"')
  })

  it('keeps the original paragraph index and leaves the text of drawing objects alone', () => {
    const inner = '<w:p><w:r><w:t>shape</w:t></w:r></w:p>'
    const outer = '<w:p><w:r><w:drawing><w:txbxContent>' + inner + '</w:txbxContent></w:drawing></w:r></w:p>'
    const result = formatWord(archive(outer + title), { rules: [{ bold: true }] })
    expect(bodyOf(result.bytes)).toContain(outer)
    expect(result).toMatchObject({ paragraphs: 1, runs: 1 })
  })

  it('allows disabled tracking and protection, multiple text elements and a property at the end of its container', () => {
    const settings = '<w:settings xmlns:w="' + w + '"><w:trackRevisions w:val="false"/>'
      + '<w:documentProtection w:edit="readOnly" w:enforcement="0"/></w:settings>'
    const text = '<w:t>测试</w:t><w:tab/><w:t>正文</w:t>'
    const source = archive(title.replace('<w:t>合同</w:t>', text), { 'word/settings.xml': settings })
    const result = formatWord(source, { rules: [{ align: 'right', bold: true }] })
    expect(result).toMatchObject({ paragraphs: 1, runs: 1 })
    const xml = bodyOf(result.bytes)
    expect(xml).toContain('<w:pStyle w:val="Title"/><w:jc w:val="right"/></w:pPr>')
    expect(xml).toContain('<w:b w:val="1"/></w:rPr>' + text)
  })

  it('rejects impossible page margins for the actual section dimensions', () => {
    const small = section.replace('11906', '7000').replace('16838', '9000')
    const source = archive(title + small)
    expect(() => formatWord(source, { marginsMm: { left: 100 } })).toThrow('no room')
    expect(() => formatWord(source, { marginsMm: { top: 90, bottom: 80 } })).toThrow('no room')
  })

  it('requires actual editable targets for each supplied range or style', () => {
    const source = archive(title + table)
    for (const request of [
      {}, { marginsMm: { top: 20 } }, { rules: [{ align: 'left', styleId: 'title' }] },
      ...[{ start: 0 }, { start: 2, end: 1 }, { end: 3 }, { start: 2, styleId: 'Title' }]
        .map(range => ({ rules: [{ ...range, bold: true }] })),
    ] as WordFormatOptions[]) expect(() => formatWord(source, request)).toThrow(ToolArgsError)
    expect(() => formatWord(archive('<w:p>' + pic + '</w:p>'), { rules: [{ bold: true }] })).toThrow('No eligible')
    expect(() => formatWord(archive('<w:p/>'), { rules: [{ align: 'both', bold: true }] })).toThrow('No eligible')
  })

  it.each([
    ['existing insertion', { [doc]: wrap('<w:p><w:ins/></w:p>') }],
    ['existing paragraph change', { [doc]: wrap('<w:p><w:pPr><w:pPrChange/></w:pPr></w:p>') }],
    ['moved text', { [doc]: wrap('<w:moveFromRangeStart/>') }],
    ['deleted header', { 'word/header1.xml': header.replace('<w:r>', '<w:del/><w:r>') }],
    ['protected', { 'word/settings.xml': '<w:settings xmlns:w="' + w + '"><w:documentProtection/></w:settings>' }],
    ['tracking enabled', { 'word/settings.xml': '<w:settings xmlns:w="' + w + '"><w:trackRevisions w:val="1"/></w:settings>' }],
    ['ambiguous paragraph', { [doc]: wrap('<w:p><w:pPr/><w:pPr/></w:p>') }],
    ['signature', { '_xmlsignatures/sig1.xml': '<Signature/>' }],
    ['signature relationship', { 'word/_rels/a.rels': '<Relationships><Relationship Type="x/digital-signature/y"/></Relationships>' }],
    ['macro', { 'word/vbaProject.bin': 'vba' }],
    ['traversal', { '../word/bad.xml': 'x' }],
    ['ambiguous entries', { 'WORD/DOCUMENT.XML': '<document/>' }],
    ['bad types', { [types]: '<Types>' + main + '</Types>' }],
    ['missing main', { [types]: typesRoot + '</Types>' }],
    ['macro content type', { [types]: typesRoot + main.replace(type, 'macroEnabled') + '</Types>' }],
    ['duplicate main', { [types]: typesRoot + main + main + '</Types>' }],
    ['bad relationships', { [rels]: '<Relationships>' + link + '</Relationships>' }],
    ['bad type URI', { [rels]: relsRoot + link.replace('http://schemas.openxmlformats.org', 'unknown') + '</Relationships>' }],
    ['external main relationship', { [rels]: relsRoot + link.replace('Id=', 'TargetMode="External" Id=') + '</Relationships>' }],
    ['duplicate main link', { [rels]: relsRoot + link + link + '</Relationships>' }],
    ['wrong main link', { [rels]: relsRoot + link.replace('word/document.xml', 'other.xml') + '</Relationships>' }],
    ['wrong word prefix', { [doc]: wrap(title).replace(w, 'urn:unrelated') }],
    ['wrong root', { [doc]: '<w:settings xmlns:w="' + w + '"/>' }],
    ['missing body', { [doc]: '<w:document xmlns:w="' + w + '"/>' }],
    ['malformed XML', { [doc]: '<broken>' }],
    ['DOCTYPE', { [doc]: '<!DOCTYPE x>' + wrap(title) }],
    ['excessive nesting', { [doc]: wrap('<x:x>'.repeat(65) + title + '</x:x>'.repeat(65)) }],
  ] as const)('rejects %s before writing anything', (_label, extra) => {
    expect(() => formatWord(archive(title, extra), options)).toThrow(ToolArgsError)
  })

  it('rejects damaged entries, oversized input and inflated size declarations', () => {
    for (const bad of [new Uint8Array(), new Uint8Array(20 * 1024 * 1024 + 1), zipSync({ 'doc.xml': strToU8('x') })]) {
      expect(() => formatWord(bad, options)).toThrow(ToolArgsError)
    }
    for (const [field, value] of [[0, 0], [8, 1], [16, 0], [24, 66 * 1024 * 1024], [24, 9 * 1024 * 1024]] as const) {
      const broken = Buffer.from(archive())
      const central = broken.indexOf('PK\x01\x02')
      broken.writeUInt32LE(value, central + field)
      expect(() => formatWord(broken, options)).toThrow(ToolArgsError)
    }
  })

  it('bounds the formatted XML in bytes, including new East Asian font attributes', () => {
    const remaining = 8 * 1024 * 1024 - Buffer.byteLength(wrap(title)) - 128
    const source = archive(title.replace('合同', 'x'.repeat(remaining)))
    expect(() => formatWord(source, { rules: [{ font: '字'.repeat(24) }] })).toThrow('Formatted document XML')
  })
})
