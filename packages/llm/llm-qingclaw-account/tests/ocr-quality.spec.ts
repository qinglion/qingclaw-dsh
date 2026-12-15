import { describe, expect, it } from 'vitest'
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
})
