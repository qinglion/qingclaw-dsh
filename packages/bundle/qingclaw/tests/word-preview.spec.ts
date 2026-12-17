import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { parseWordPreview, type WordSource } from '../src/word-preview.ts'

function source(bytes: Uint8Array): WordSource {
  return { size: bytes.length, read: async (offset, length) => bytes.subarray(offset, offset + length) }
}

function word(text: string, others: Record<string, Uint8Array> = {}) {
  return source(zipSync({ 'word/document.xml': strToU8('<w:document><w:body>' + text + '</w:body></w:document>'), ...others }))
}

const media = 'word/media/proof.png'
const relationship = 'word/_rels/document.xml.rels'
const relation = '<Relationship Id="p" Target="media/proof.png"/>'
const image = '<w:p><w:r><a:blip r:embed="p"/></w:r></w:p>'

function relations(content: string) {
  return strToU8('<Relationships>' + content + '</Relationships>')
}

describe('Word Markdown preview', () => {
  it('separates tab stops from tab characters and labels unreferenced headers without losing their text', async () => {
    const doc = await parseWordPreview(word(
      '<w:p><w:pPr><w:tabs><w:tab w:val="right" w:pos="1200"/></w:tabs></w:pPr>'
      + '<w:r><w:t>金额</w:t><w:tab/><w:t>120</w:t></w:r></w:p><w:sectPr><w:footerReference r:id="f"/></w:sectPr>',
      {
        [relationship]: relations('<Relationship Id="h" Target="header1.xml"/><Relationship Id="f" Target="footer1.xml"/>'),
        'word/header1.xml': strToU8('<w:hdr><w:p><w:t>旧名称</w:t></w:p></w:hdr>'),
        'word/footer1.xml': strToU8('<w:ftr><w:p><w:t>页脚</w:t></w:p></w:ftr>'),
      },
    ))
    expect(doc.lines).toEqual(['[P1] 金额\t120', '[header1:未引用] 旧名称', '[footer1] 页脚'])
    expect(doc.paragraphs[0]).toBe('document 金额\t120')
  })

  it('links footnotes and endnotes without numbering separators as body paragraphs', async () => {
    const doc = await parseWordPreview(word(
      '<w:p><w:t>付款条件</w:t><w:footnoteReference w:id="2"/><w:endnoteReference w:id="4"/></w:p><w:p><w:t>末段</w:t></w:p>',
      {
        [relationship]: relations('<Relationship Id="f" Target="footnotes.xml"/><Relationship Id="e" Target="endnotes.xml"/>'),
        'word/footnotes.xml': strToU8('<w:footnotes><w:footnote w:type="separator" w:id="-1"><w:p/></w:footnote>'
          + '<w:footnote w:id="2"><w:p><w:t>限工作日</w:t></w:p>' + image + '</w:footnote></w:footnotes>'),
        'word/_rels/footnotes.xml.rels': relations(relation),
        [media]: Uint8Array.of(3),
        'word/endnotes.xml': strToU8('<w:endnotes><w:endnote w:id="4"><w:p><w:t>以到账为准</w:t></w:p></w:endnote></w:endnotes>'),
      },
    ))
    expect(doc.lines).toEqual([
      '[P1] 付款条件[footnote:2][endnote:4]', '[P2] 末段', '[footnote:2] 限工作日', '[footnote:2] [IMG-001]', '[endnote:4] 以到账为准',
    ])
    expect(doc.images[0]?.part).toBe(media)
  })

  it('preserves drawing text without shifting Word paragraph IDs or resetting bold inside a Word run', async () => {
    const doc = await parseWordPreview(word([
      '<w:p><w:r><w:b/><w:t>正文</w:t><a:p><a:r><a:t>附图</a:t></a:r></a:p><w:t>结束</w:t></w:r></w:p>',
      '<a:p><a:r><a:t>图表</a:t><a:blip r:embed="p"/></a:r></a:p>',
      '<p xmlns="http://schemas.openxmlformats.org/drawingml/2006/main"><t>批注</t></p>',
      '<w:p><w:r><w:t>第二段</w:t></w:r></w:p>',
    ].join('')))
    expect(doc.lines).toEqual(['[P1] **正文****附图****结束**', '[drawing] 图表[IMG-001]', '[drawing] 批注', '[P2] 第二段'])
    expect(doc.paragraphs).toEqual(['document 正文附图结束', 'document 第二段'])
    expect(doc.textLength).toBe('正文附图结束图表批注第二段'.length)
  })

  it('keeps nested table rows inside their parent cell in paragraph order', async () => {
    const doc = await parseWordPreview(word([
      '<w:tbl><w:tr><w:tc><w:p><w:t>甲</w:t></w:p>',
      '<w:tbl><w:tr><w:tc><w:p><w:t>乙</w:t></w:p></w:tc></w:tr></w:tbl>',
      '<w:p><w:t>丙</w:t></w:p></w:tc></w:tr></w:tbl>',
    ].join('')))
    expect(doc.lines).toHaveLength(2)
    expect(doc.lines[0]).toMatch(/\[P1\] 甲.*\[P2\] 乙.*\[P3\] 丙/u)
  })

  it('keeps Word paragraph indices through empty paragraphs and tables, and labels headers and footers separately', async () => {
    const file = word([
      '<w:p><w:pPr><w:pStyle w:val="H1"/></w:pPr><w:r><w:t>证据</w:t></w:r></w:p>',
      '<w:p/>',
      '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>付款</w:t></w:r><w:hyperlink><w:r><w:t>原始凭证</w:t></w:r></w:hyperlink></w:p>',
      '<w:tbl><w:tr><w:tc><w:p><w:t>项目</w:t></w:p></w:tc><w:tc><w:p><w:t>金额</w:t></w:p></w:tc></w:tr>',
      '<w:tr><w:tc><w:p><w:t>A|B</w:t></w:p><w:p><w:t>C</w:t></w:p></w:tc><w:tc><w:p><w:t>12345.67</w:t></w:p></w:tc></w:tr></w:tbl>',
      '<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:t>结尾</w:t></w:p>',
    ].join(''), {
      [relationship]: relations('<Relationship Id="h" Target="header1.xml"/><Relationship Id="f" Target="/word/footer2.xml"/>'),
      'word/header1.xml': strToU8('<w:hdr><w:p><w:t>QC-301</w:t></w:p></w:hdr>'),
      'word/footer2.xml': strToU8('<w:ftr><w:p><w:t>F-601</w:t></w:p></w:ftr>'),
      'word/styles.xml': strToU8('<w:styles><w:style w:styleId="H1"><w:name w:val="heading 1"/></w:style></w:styles>'),
    })
    const doc = await parseWordPreview(file)
    expect(doc.lines).toEqual([
      '# [P1] 证据', '[P2]', '[P3] **付款**原始凭证',
      '| [P4] 项目 | [P5] 金额 |', '| --- | --- |', '| [P6] A\\|B<br>[P7] C | [P8] 12345.67 |',
      '- [P9] 结尾', '[header1] QC-301', '[footer2] F-601',
    ])
    expect(doc.paragraphs[2]).toBe('document 付款原始凭证')
    expect(doc.paragraphs[7]).toBe('document 12345.67')
    expect(doc.paragraphs.slice(-2)).toEqual(['header1 QC-301', 'footer2 F-601'])
    expect(doc.textLength).toBe('证据付款原始凭证项目金额A|BC12345.67结尾'.length)
  })

  it('indexes every occurrence and lazily reads a selected picture through a new source after preview cancellation', async () => {
    const controller = new AbortController()
    const data = Uint8Array.of(8, 0, 1)
    const parts = { [relationship]: relations(relation), [media]: data }
    const doc = await parseWordPreview(word(image.repeat(2), parts), controller.signal)
    controller.abort()
    expect(doc.textLength).toBe(0)
    expect(doc.lines).toEqual(['[P1] [IMG-001]', '[P2] [IMG-002]'])
    expect(doc.paragraphs).toEqual(['document [image]', 'document [image]'])
    const selected = doc.images[1]!
    expect(selected).toMatchObject({ id: 2, part: media, size: data.length })
    expect(await selected.read(word(image.repeat(2), parts))).toEqual(data)
    expect(await selected.read(word(image, { comment: strToU8('repacked'), ...parts }))).toEqual(data)
    const larger = await parseWordPreview(word(image, { padding: strToU8('padding'.repeat(100_000)), ...parts }))
    expect(await larger.images[0]!.read(word(image, parts))).toEqual(data)
    await expect(selected.read(word(image, { ...parts, [media]: Uint8Array.of(8, 1, 1) }))).rejects.toMatchObject({
      code: 'OFFICE_INVALID_DOCUMENT',
    })
  })

  it('retains visible positions of missing or external images without loading their targets', async () => {
    const doc = await parseWordPreview(word(image + '<w:p><v:imagedata r:id="unknown"/></w:p>', {
      [relationship]: relations('<Relationship Id="p" TargetMode="External" Target="media/proof.png"/>'),
      [media]: Uint8Array.of(0),
    }))
    expect(doc.lines).toEqual(['[P1] [IMG-001]', '[P2] [IMG-002]'])
    for (const item of doc.images) {
      expect(item.part).toBe('')
      await expect(item.read(word(''))).rejects.toThrow('external or missing')
    }
  })

  it('keeps an image-heavy Word document readable without copying the large media entry', async () => {
    const data = new Uint8Array(21 * 1024 * 1024)
    const file = source(zipSync({
      'word/document.xml': strToU8('<document><p><t>证据</t></p>' + image + '</document>'),
      [relationship]: relations(relation), [media]: data,
    }, { level: 0 }))
    let bytesRead = 0
    const doc = await parseWordPreview({
      size: file.size,
      async read(offset, length) {
        bytesRead += length
        return file.read(offset, length)
      },
    })
    expect(doc.lines).toEqual(['[P1] 证据', '[P2] [IMG-001]'])
    expect(doc.images[0]?.size).toBe(data.length)
    expect(bytesRead).toBeLessThan(160 * 1024)
  })

  it('streams large XML through multibyte boundaries without losing the final paragraph', async () => {
    const section = '<w:p><w:t>' + '✓📑'.repeat(512) + '</w:t></w:p>'
    const file = word(section.repeat(2400) + '<w:p><w:t>END</w:t></w:p>')
    const doc = await parseWordPreview(file)
    expect(doc.paragraphs.length).toBe(2401)
    expect(doc.paragraphs.at(-1)).toBe('document END')
    expect(doc.paragraphs[2222]).toBe('document ' + '✓📑'.repeat(512))
  })

  it('rejects malformed, ambiguous, truncated or damaged input before returning partial text', async () => {
    const damaged = zipSync({ 'word/document.xml': strToU8('<document><p><t>123</t></p></document>') }, { level: 0 })
    damaged[Buffer.from(damaged).indexOf('123')] = 52
    for (const file of [
      word('<p>'),
      word('<t/>', { 'word/Document.xml': strToU8('<document/>') }),
      word('<p/>', { '../hidden': strToU8('outside') }),
      source(zipSync({ 'word/document.xml': strToU8('<!DOCTYPE doc><document/>') })),
      source(damaged),
      { size: 260_000, read: async () => new Uint8Array(1) },
    ]) await expect(parseWordPreview(file)).rejects.toMatchObject({ code: 'OFFICE_INVALID_DOCUMENT' })
  })

  it('caps a single text node with excessive line breaks without truncating the returned document', async () => {
    await expect(parseWordPreview(word('<w:p><w:t>' + '\n'.repeat(320_000) + 'END</w:t></w:p>')))
      .rejects.toThrow('Too many Word lines.')
  })

  it('propagates cancellation from source reads', async () => {
    const controller = new AbortController()
    const reason = new DOMException('Stopped.', 'AbortError')
    const file = word('<w:p/>')
    const promise = parseWordPreview({
      size: file.size,
      read(offset, length) {
        controller.abort(reason)
        return file.read(offset, length)
      },
    }, controller.signal)
    await expect(promise).rejects.toBe(reason)
  })
})
