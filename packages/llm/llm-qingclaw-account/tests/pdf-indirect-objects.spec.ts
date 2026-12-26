/** PDF selections whose first page needs objects outside the initial byte ranges. */
import { expect, it } from 'vitest'
import { withLargePdf } from '../src/large-pdf.ts'
import { readPdfText } from '../src/local-pdf.ts'

type DistantObject = 'StructTreeRoot' | 'Resources' | 'TrimBox'

function sourcePdf(kind: DistantObject): Uint8Array {
  const tagged = kind === 'StructTreeRoot'
  const catalog = tagged ? '/MarkInfo << /Marked true >> /StructTreeRoot 10 0 R' : ''
  const resources = '<< /Font << /F1 3 0 R >> >>'
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${catalog} >>`,
    '<< /Type /Pages /Count 3 /Kids [4 0 R 6 0 R 8 0 R] /MediaBox [0 0 240 100] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  for (const [index, label] of ['first', 'excluded', 'last'].entries()) {
    let text = `BT /F1 12 Tf 20 60 Td (${label}) Tj ET`
    let attributes = '/Resources ' + resources
    if (index === 0) {
      if (tagged) {
        attributes += ' /StructParents 0'
        text = `/P << /MCID 0 >> BDC ${text} EMC`
      } else if (kind === 'Resources') attributes = '/Resources 10 0 R'
      else attributes += ' /TrimBox 10 0 R'
    }
    objects.push(`<< /Type /Page /Parent 2 0 R /Contents ${5 + index * 2} 0 R ${attributes} >>`,
      `<< /Length ${text.length} >>\nstream\n${text}\nendstream`)
  }
  if (tagged) {
    objects.push(
      '<< /Type /StructTreeRoot /K [11 0 R] /ParentTree 12 0 R /ParentTreeNextKey 1 >>',
      '<< /Type /StructElem /S /P /P 10 0 R /Pg 4 0 R /K 0 >>',
      '<< /Nums [0 [11 0 R]] >>',
    )
  } else objects.push(kind === 'Resources' ? resources : '[0 0 220 100]')

  // Keep the referenced objects apart from the pages, one another and the xref.
  const gap = ('%' + 'x'.repeat(118) + '\n').repeat(100)
  let data = '%PDF-1.7\n'
  const offsets = ['0000000000 65535 f ']
  for (const [index, body] of objects.entries()) {
    if (index >= 9) data += gap
    offsets.push(`${String(data.length).padStart(10, '0')} 00000 n `)
    data += `${index + 1} 0 obj\n${body}\nendobj\n`
  }
  data += gap
  const xref = `xref\n0 ${offsets.length}\n${offsets.join('\n')}\ntrailer\n<< /Size ${offsets.length} /Root 1 0 R >>`
  return new TextEncoder().encode(`${data}${xref}\nstartxref\n${data.length}\n%%EOF\n`)
}

async function checkSelection(kind: DistantObject, mode: 'memory' | 'range', runtime?: string) {
  const data = sourcePdf(kind)
  const original = Buffer.from(data)
  const read = async (offset: number, length: number) => data.subarray(offset, offset + length)
  const input = mode === 'memory' ? data : read
  const signal = new AbortController().signal
  await withLargePdf(data.length, input, signal, async (pdf) => {
    expect(pdf.count).toBe(3)
    const indexes = []
    const texts = []
    for await (const batch of pdf.split([0, 2])) {
      expect(batch.reason).toBeUndefined()
      indexes.push(...batch.indexes)
      const pages = await readPdfText(batch.bytes!, signal)
      texts.push(...pages.map(page => page.text))
    }
    expect(indexes).toEqual([0, 2])
    expect(texts).toEqual(['first', 'last'])
  }, runtime)
  expect(original.equals(data)).toBe(true)
}

it.each(['StructTreeRoot', 'Resources', 'TrimBox'] as const)('exports a memory snapshot with an indirect /%s', async (kind) => {
  await checkSelection(kind, 'memory')
})

it.each(['StructTreeRoot', 'Resources'] as const)('loads an indirect /%s from selected ranges', async (kind) => {
  await checkSelection(kind, 'range')
})

const runtime = process.env.DSH_PRIMARY_RUNTIME
it.runIf(runtime)('exports a ranged page with an indirect /TrimBox using the bundled parser', async () => {
  await checkSelection('TrimBox', 'range', runtime)
}, 30_000)
