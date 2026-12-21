import { describe, expect, it } from 'vitest'
import { cloudOcrDocument, formatOcrPreview } from '../src/ocr-output.ts'
import { ocrIssue } from '../src/ocr-quality.ts'

describe('OCR quality warnings', () => {
  it.each(['', '   ', '\u200B\uFEFF\t\n'])('flags empty or invisible text %j', (text) => {
    expect(ocrIssue(text)).toBe('empty_text')
  })

  it('flags placeholder tables and heavily corrupted transcripts without rejecting ordinary headers', () => {
    const headers = Array.from({ length: 20 }, (_, i) => 'Col' + String(i)).join(' | ')
    expect(ocrIssue(headers)).toBeUndefined()
    expect(ocrIssue(headers + ' | Col20')).toBe('column_placeholders')
    expect(ocrIssue(headers + ' | Col20\n' + 'A1 B2 C3 '.repeat(50))).toBeUndefined()
    expect(ocrIssue('x\uFFFDy\uFFFD')).toBe('replacement_characters')
    expect(ocrIssue('10.00 USD \uFFFD after conversion')).toBeUndefined()
  })

  it('warns on a dominant letter loop, preserving real short text, digits and table borders', () => {
    expect(ocrIssue('地'.repeat(199))).toBeUndefined()
    expect(ocrIssue('地'.repeat(200))).toBe('repeated_text')
    expect(ocrIssue('n m '.repeat(100))).toBe('repeated_text')
    expect(ocrIssue('地'.repeat(100) + 'ABCDE'.repeat(20))).toBeUndefined()
    expect(ocrIssue('地'.repeat(101) + 'ABCDE'.repeat(20))).toBe('repeated_text')
    expect(ocrIssue('付款'.repeat(10) + '0'.repeat(300) + '-'.repeat(600))).toBeUndefined()
    expect(ocrIssue('已付款壹万元')).toBeUndefined()
  })

  it.each(['stop', 'length'])('omits a runaway cloud transcript from the preview on %s', (finish_reason) => {
    const text = '登记信息\n' + '许可范围\n\n'.repeat(2_668)
    const result = cloudOcrDocument({
      page_count: 3,
      pages: [
        { index: 0, text: '申请材料', finish_reason: 'stop' },
        { index: 1, text, text_layer: '附件目录', finish_reason },
        { index: 2, text: '签章页', finish_reason: 'stop' },
      ],
    })
    const preview = formatOcrPreview(result)
    expect(result.pages[1]).toMatchObject({
      text, quality: 'review', quality_reason: 'repeated_text',
      finish_reason: finish_reason === 'stop' ? 'review' : 'length',
    })
    expect(JSON.parse(preview.split('\n')[0]!)).toMatchObject({
      displayed_pages: 3, cloud_ocr_pages: 3, review_pages: [2], unresolved_pages: [2],
    })
    expect(preview).toContain('Page 1\n申请材料\n\nPage 2\n附件目录\n[OCR omitted for review: repeated_text]\n\nPage 3\n签章页')
    expect(preview).not.toContain('许可范围')
  })

  it('detects adjacent short labels across blank lines and invisible separators', () => {
    expect(ocrIssue('登记日期\n' + '负 责 人\r\n\r\n'.repeat(200))).toBe('repeated_text')
    expect(ocrIssue('Status\u200B\t\u2028'.repeat(200))).toBe('repeated_text')
    expect(ocrIssue('机构登记编号\n'.repeat(200) + '附注')).toBe('repeated_text')
  })

  it('requires a majority of the page and at least 64 consecutive label lines', () => {
    expect(ocrIssue('申请人\n'.repeat(66))).toBeUndefined()
    expect(ocrIssue('申请人\n'.repeat(67))).toBe('repeated_text')
    expect(ocrIssue('签字盖章\n'.repeat(63))).toBeUndefined()
    expect(ocrIssue('签字盖章\n'.repeat(64) + '1'.repeat(256))).toBeUndefined()
    expect(ocrIssue('签字盖章\n\u200B\n'.repeat(64) + '1'.repeat(255))).toBe('repeated_text')
    expect(ocrIssue('签字盖章'.repeat(2_000))).toBeUndefined()
    expect(ocrIssue('abcdefghijkl\n'.repeat(64))).toBe('repeated_text')
    expect(ocrIssue('abcdefghijklm\n'.repeat(64))).toBeUndefined()
  })

  it('preserves amounts, ordinary contract clauses and short or scattered runs of labels', () => {
    expect(ocrIssue('1,000.00元\n'.repeat(200))).toBeUndefined()
    expect(ocrIssue('人民币壹万元整\n'.repeat(200))).toBeUndefined()
    expect(ocrIssue('双方应按照约定的日期支付合同价款。\n'.repeat(200))).toBeUndefined()
    expect(ocrIssue('法定代表人\n'.repeat(40))).toBeUndefined()
    expect(ocrIssue(('签字盖章\n'.repeat(40) + '---\n').repeat(100))).toBeUndefined()
    expect(ocrIssue('签字盖章\n'.repeat(200) + '1'.repeat(800))).toBeUndefined()
  })
})

it('flags malformed numeric cells without rewriting prices, dates or section numbers in prose', () => {
  for (const value of ['38,590,43', '12.805.67', '0.80%6', '2026-01-06 12.805.67', '借款本金人民币120.000.00元']) {
    expect(ocrIssue('金额\n' + value)).toBe('suspicious_number')
  }
  for (const value of ['38,590.43', '2026.09.17', '30,810.00', '0.80%', '第 12.805.67 条', '12.345,67', '2026-01-06 12,805.67']) {
    expect(ocrIssue(value)).toBeUndefined()
  }
})

it('adds and retires advisory patterns on cached local pages without hiding an independent issue', async () => {
  const { refreshAmountHint } = await import('../src/ocr-quality.ts')
  const page = { source: 'local_ocr' as const, text: '100.000.000.00', index: 0, finish_reason: 'stop' }
  const active = ['###.###.###.##']
  const marked = refreshAmountHint(page, active)
  expect(marked.quality_reason).toBe('amount_hint')
  expect(refreshAmountHint(marked)).toEqual(page)
  const low = { ...page, quality: 'review' as const, quality_reason: 'low_confidence' }
  expect(refreshAmountHint(low, active)).toEqual(low)
})
