/** Synthetic PDFs with independent text markers and optional distant annotation arrays. @module */

interface Annotations {
  pages: number[]
  indirect: boolean
  kind?: 'attachment' | 'invalid'
}

/**
 * Build an ASCII PDF with one text marker per page.
 * @param markers - simple ASCII text without PDF delimiters, in source order.
 * @param annotations - one-based pages with squares, embedded files or malformed annotations. Omit for plain text.
 * @returns PDF source including the cross-reference table.
 */
export function textPdf(markers: string[], annotations?: Annotations): string {
  const pageRefs = markers.map((_, index) => `${4 + index * 2} 0 R`)
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${markers.length} /Kids [${pageRefs.join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  const firstArray = 4 + markers.length * 2
  for (const [index, marker] of markers.entries()) {
    const commands = `BT /F1 12 Tf 20 60 Td (${marker}) Tj ET`
    let annots = ''
    if (annotations?.pages.includes(index + 1)) {
      const array = firstArray + 2 * annotations.pages.indexOf(index + 1)
      const direct = `[${array + 1} 0 R]`
      const indirect = `${array} 0 R`.padEnd(direct.length)
      annots = ' /Annots ' + (annotations.indirect ? indirect : direct)
    }
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 100] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R${annots} >>`,
      `<< /Length ${commands.length} >>\nstream\n${commands}\nendstream`,
    )
  }
  for (const page of annotations?.pages ?? []) {
    objects.push(`[${objects.length + 2} 0 R]`)
    if (annotations?.kind === 'invalid') objects.push('(not a dictionary)')
    else if (annotations?.kind === 'attachment') {
      const file = `<< /Type /Filespec /F (other.txt) /EF << /F ${firstArray + 2 * annotations.pages.length} 0 R >> >>`
      objects.push(`<< /Type /Annot /Subtype /FileAttachment /Rect [5 5 60 30] /FS ${file} >>`)
    } else objects.push(`<< /Type /Annot /Subtype /Square /Rect [5 5 60 30] /Contents (Box ${page}) >>`)
  }
  if (annotations?.kind === 'attachment') objects.push('<< /Type /EmbeddedFile /Length 5 >>\nstream\nextra\nendstream')
  // Keep indirect arrays outside the ranges containing page dictionaries, contents and xref.
  const gap = ('%' + 'x'.repeat(118) + '\n').repeat(100)
  let pdf = '%PDF-1.4\n'
  const offsets = ['0000000000 65535 f ']
  for (const [index, body] of objects.entries()) {
    if (index + 1 >= firstArray && (index + 1 - firstArray) % 2 === 0) pdf += gap
    offsets.push(`${String(pdf.length).padStart(10, '0')} 00000 n `)
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
  }
  if (annotations) pdf += gap
  return pdf + `xref\n0 ${offsets.length}\n${offsets.join('\n')}\ntrailer << /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF`
}

/**
 * @param options - page count and one-based annotated pages. Defaults to a 17-page document with an indirect array on page 1.
 * @returns PDF bytes with a unique text layer on every page.
 */
export function annotatedPdf(options: { count?: number; pages?: number[]; indirect?: boolean } = {}): Uint8Array {
  const { count = 17, pages = [1], indirect = true } = options
  const markers = Array.from({ length: count }, (_, i) => `Page ${i + 1}`)
  return Buffer.from(textPdf(markers, { pages, indirect }))
}
