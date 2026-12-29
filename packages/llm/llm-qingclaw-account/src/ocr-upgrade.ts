/** A per-read human decision before repeating potentially billable legacy OCR. @module */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-questions'

/**
 * Ask about a new paid request only for pages without an identified pending order.
 * @param ctx - Host with an optional interactive question provider.
 * @param agent - Live conversation that requested the read.
 * @param file - Source basename, without the local directory.
 * @param pages - One-based original page numbers eligible for the new request.
 * @param signal - Cancellation of this document read.
 * @returns True only after a single explicit approval. The decision is never remembered.
 */
export async function approveLegacyUpload(
  ctx: Context, agent: ToolExecution['agent'], file: string, pages: readonly number[], signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted()
  const questions = ctx.get('userQuestions')
  if (!agent || !questions || !pages.length) return false
  const id = 'qingclaw-pdf-order-check'
  const reject = '仅保留本地结果'
  const approve = '确认本次上传并计费'
  const ranges: string[] = []
  for (let i = 0; i < pages.length; i++) {
    const start = pages[i]
    if (start === undefined) return false
    let end = start
    while (pages[i + 1] === end + 1) {
      end++
      i++
    }
    ranges.push(start === end ? String(start) : `${start}–${end}`)
  }
  const selection = ranges.join(', ')
  // The generic approval card renders its detail as Markdown.
  const name = file.replace(/[\r\n]/gu, ' ').replace(/[\\`*_\[\]<>#|~]/gu, '\\$&')
  const display = {
    question: { en: 'Start a new paid OCR request?', zh: '确认重新提交云端识别？' },
    detail: {
      en: `${name} · ${pages.length} page(s) (${selection}). An earlier PDF read may cover these pages. Check your usage before continuing. These pages may be charged again. Decline to keep the local result.`,
      zh: `${name} · 共 ${pages.length} 页（${selection}）。旧版可能已识别这些页面，请先核对用量明细。继续上传可能再次扣费，拒绝后只保留本地结果。`,
    },
    approve: { en: 'Upload and pay for this read', zh: approve },
  }
  try {
    const { answers } = await questions.ask({ agent, signal, questions: [{
      id, question: display.question.zh, detail: display.detail.zh,
      options: [{ label: reject }, { label: approve }],
      intent: { kind: 'approval', approve, reject, display },
    }] })
    signal.throwIfAborted()
    const [answer] = answers
    return answers.length === 1 && answer?.id === id && !answer.custom
      && answer.selected.length === 1 && answer.selected[0] === approve
  } catch {
    // Closed, unavailable and delegated question providers cannot authorize a charge.
    signal.throwIfAborted()
    return false
  }
}
