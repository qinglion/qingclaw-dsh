/**
 * Run with QINGCLAW_WORD_VOLUME=1 pnpm exec vitest run packages/bundle/qingclaw/tests/word-preview-volume.spec.ts --maxWorkers=1
 * Reports local Markdown indexing, process RSS and provider reads. File creation, picture access, OCR and model latency
 * are outside the timed interval. Use -t '500 MiB' for a single size in a fresh worker.
 */
import { closeSync, openSync, writeSync } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { strToU8, Zip, ZipDeflate, ZipPassThrough } from 'fflate'
import { expect, it } from 'vitest'
import { parseWordPreview, type WordSource } from '../src/word-preview.ts'

function chunk(tag: string, data: Buffer) {
  const bytes = Buffer.alloc(12 + data.length)
  bytes.writeUInt32BE(data.length)
  bytes.write(tag, 4)
  bytes.set(data, 8)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}

// 1024 × 1024 grayscale samples. No compression, so each image contributes a little over one MiB.
function picture(shade: number) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(1024)
  header.writeUInt32BE(1024, 4)
  header[8] = 8
  const pixels = Buffer.alloc(1025 * 1024, shade)
  for (let i = 0; i < pixels.length; i += 1025) pixels[i] = 0
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels, { level: 0 })), chunk('IEND', Buffer.alloc(0)),
  ])
}

function amount(i: number) {
  return '第 ' + String(i) + ' 份证据，金额 ' + (123 + i / 10).toFixed(2) + ' 元'
}

function writeSample(path: string, count: number) {
  const fd = openSync(path, 'wx', 0o600)
  try {
    const zip = new Zip((error, bytes) => {
      if (error) throw error
      for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset)
    })
    function xml(name: string, content: string) {
      const entry = new ZipDeflate(name)
      zip.add(entry)
      entry.push(strToU8(content), true)
    }
    const schema = 'http://schemas.openxmlformats.org/'
    const rel = schema + 'officeDocument/2006/relationships'
    const drawing = schema + 'drawingml/2006/'
    const start = '<Relationships xmlns="' + schema + 'package/2006/relationships">'
    xml('[Content_Types].xml', '<Types xmlns="' + schema + 'package/2006/content-types">'
      + '<Default Extension="png" ContentType="image/png"/>'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
      + '</Types>')
    xml('_rels/.rels', start + '<Relationship Id="rId0" Type="' + rel + '/officeDocument" Target="word/document.xml"/></Relationships>')
    let body = '<w:document xmlns:w="' + schema + 'wordprocessingml/2006/main" xmlns:r="' + rel + '" xmlns:a="' + drawing + 'main" '
      + 'xmlns:wp="' + drawing + 'wordprocessingDrawing" xmlns:pic="' + drawing + 'picture"><w:body>'
    let relationships = start
    const images = [20, 55, 80, 120, 225].map(picture)
    for (let i = 1; i <= count; i++) {
      const id = String(i)
      const name = id + '.png'
      relationships += '<Relationship Id="rId' + id + '" Type="' + rel + '/image" Target="media/' + name + '"/>'
      body += '<w:p><w:r><w:t>' + amount(i) + '</w:t><w:drawing><wp:inline><wp:extent cx="4572000" cy="4572000"/>'
        + '<wp:docPr id="' + id + '" name="' + name + '"/><a:graphic><a:graphicData uri="' + drawing + 'picture"><pic:pic>'
        + '<pic:nvPicPr><pic:cNvPr id="' + id + '" name="' + name + '"/><pic:cNvPicPr/></pic:nvPicPr>'
        + '<pic:blipFill><a:blip r:embed="rId' + id + '"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
        + '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="4572000" cy="4572000"/></a:xfrm>'
        + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>'
        + '</wp:inline></w:drawing></w:r></w:p>'
    }
    xml('word/document.xml', body + '<w:p><w:r><w:t>END-012</w:t></w:r></w:p></w:body></w:document>')
    xml('word/_rels/document.xml.rels', relationships + '</Relationships>')
    for (let i = 1; i <= count; i++) {
      const file = new ZipPassThrough('word/media/' + String(i) + '.png')
      zip.add(file)
      file.push(images[i % images.length]!, true)
    }
    zip.end()
  } finally {
    closeSync(fd)
  }
}

it.runIf(process.env.QINGCLAW_WORD_VOLUME === '1').each([50, 100, 500])('indexes %i MiB of inline PNGs', async (count) => {
  const dir = await mkdtemp(join(tmpdir(), 'qingclaw-word-volume-'))
  try {
    const path = join(dir, 'sample.docx')
    writeSample(path, count)
    const file = await open(path)
    try {
      let bytesRead = 0
      const source: WordSource = {
        size: (await file.stat()).size,
        async read(position, length) {
          const data = await file.read({ position, length, buffer: Buffer.allocUnsafe(length) })
          bytesRead += data.bytesRead
          return data.buffer.subarray(0, data.bytesRead)
        },
      }
      const before = process.memoryUsage.rss()
      const start = performance.now()
      const preview = await parseWordPreview(source)
      const elapsedMs = performance.now() - start
      const rssDelta = process.memoryUsage.rss() - before
      console.log({ archiveBytes: source.size, bytesRead, elapsedMs, rssDelta, imageCount: preview.images.length })
      expect(source.size).toBeGreaterThan(count * 1024 * 1024)
      expect(bytesRead).toBeLessThan(512 * 1024)
      expect(preview.images.length).toBe(count)
      expect(preview.paragraphs).toHaveLength(count + 1)
      expect(preview.paragraphs.at(-1)).toBe('document END-012')
      for (let i = 1; i <= count; i++) {
        expect(preview.lines[i - 1]).toBe('[P' + String(i) + '] ' + amount(i) + '[IMG-' + String(i).padStart(3, '0') + ']')
        expect(preview.images[i - 1]?.part).toBe('word/media/' + String(i) + '.png')
      }
      const last = await preview.images.at(-1)!.read(source)
      expect(crc32(last)).toBe(crc32(picture(20)))
      expect(bytesRead).toBeLessThan(2 * 1024 * 1024)
    } finally {
      await file.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 60_000)
