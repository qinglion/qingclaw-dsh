/** Page-level OCR diagnostics shared by the local and cloud readers. @module */

/**
 * Flag likely failed transcriptions for review without altering the original text.
 * @param text - one OCR transcript, excluding the native PDF text layer.
 * @returns a reason for review, or undefined when no quality warning applies.
 */
export function ocrIssue(text: string): string | undefined {
  const compact = text.replace(/[\s\p{Cf}]/gu, '')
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
    for (const run of compact.matchAll(/(\p{L}{1,2}?)\1{19,}/gu)) {
      if (run[0].length > compact.length / 2) return 'repeated_text'
    }
  }
  return undefined
}
