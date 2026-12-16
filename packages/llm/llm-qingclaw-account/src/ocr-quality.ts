/** Page-level OCR diagnostics shared by the local and cloud readers. @module */

function compactText(text: string): string {
  return text.replace(/[\s\p{Cf}]/gu, '')
}

// A short label must repeat on consecutive lines and dominate the entire page.
// Keep line boundaries so ordinary clauses and rows with varying amounts stay visible.
function hasRepeatedLabel(text: string, compactLength: number): boolean {
  let previous = ''
  let copies = 0
  for (const [line] of text.matchAll(/.+/g)) {
    const label = compactText(line)
    if (!label) continue
    if (label !== previous) {
      previous = label
      copies = 0
    }
    copies++
    if (copies >= 64 && copies * label.length > compactLength / 2) {
      // Chinese amounts written out in words consist entirely of letters.
      return /^\p{L}{3,12}$/u.test(label) && !/[零一二三四五六七八九十百千万亿两壹贰叁肆伍陆柒捌玖拾佰仟]/u.test(label)
    }
  }
  return false
}

/**
 * Flag likely failed transcriptions, including runaway lines of the same short label,
 * for review without altering the original text.
 * @param text - one OCR transcript, excluding the native PDF text layer.
 * @returns a reason for review, or undefined when no quality warning applies.
 */
export function ocrIssue(text: string): string | undefined {
  const compact = compactText(text)
  if (!compact) return 'empty_text'
  if (compact.includes('\uFFFD') && compact.replaceAll('\uFFFD', '').length <= compact.length * 0.75) {
    return 'replacement_characters'
  }

  // A failed table can consist almost entirely of generated column labels.
  let labels = 0
  let labelLength = 0
  for (const match of compact.matchAll(/Col[0-9]+/gu)) {
    labels++
    labelLength += match[0].length
  }
  if (labels > 20 && labelLength > compact.length / 2) return 'column_placeholders'

  // Legal documents contain long rules, account numbers and amounts. Check letters
  // rather than punctuation or digits, and allow short tails of repeated characters.
  if (compact.length >= 200) {
    if (hasRepeatedLabel(text, compact.length)) return 'repeated_text'
    for (const run of compact.matchAll(/(\p{L}{1,2}?)\1{19,}/gu)) {
      if (run[0].length > compact.length / 2) return 'repeated_text'
    }
  }
  return undefined
}
