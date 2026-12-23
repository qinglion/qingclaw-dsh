/** Reversible request previews for large, old search results on the account route. */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { MessageId, RequestMessage, ToolCallId, ToolResultMessage, ToolSchema } from '@deepseek-ai/dsh-llm'

const RECALL = 'qingclaw_recall_search'
const SEARCHES = new Set(['web_search', 'grep', 'glob'])
const RETRIEVALS = new Set([...SEARCHES, 'read', 'office_read', 'parse_document', 'web_fetch'])
const PAGE = 6000
const MIN_TOTAL = 16_000

interface Search {
  index: number
  name: string
  message: ToolResultMessage
  text: string
  recovering: boolean
}

// The next user input has not been appended at turn/start. At dispatch we
// protect both the current and preceding explicit user requests.
function oldSearches(messages: readonly RequestMessage[], protect: number, through?: MessageId): Search[] {
  const last = through === undefined ? -1 : messages.findIndex(message => message.role === 'tool' && message.id === through)
  let cutoff = messages.length
  while (cutoff > 0) {
    const message = messages[--cutoff]
    if (message?.role === 'user' && message.source?.kind === 'user' && --protect === 0) break
  }
  const calls = new Map<ToolCallId, string | undefined>()
  const results: Search[] = []
  let total = 0
  for (let index = 0; index < Math.max(cutoff, last + 1); ++index) {
    const message = messages[index]
    if (message?.role === 'assistant') {
      calls.clear()
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue
        // Do not shorten workspace instructions, mutations or results with ambiguous ownership.
        const readable = RETRIEVALS.has(block.name) && !/(?:AGENTS|CLAUDE|README|SKILL)\.md\b/iu.test(block.arguments)
        calls.set(block.id, readable && !calls.has(block.id) ? block.name : undefined)
      }
    }
    if (message?.role !== 'tool') continue
    const name = calls.get(message.toolCallId)
    calls.delete(message.toolCallId)
    const block = message.content[0]
    const recovering = index <= last
    if (!name || (!recovering && (index >= cutoff || !SEARCHES.has(name))) || message.source.callId !== message.toolCallId
      || message.isError || message.content.length !== 1 || block?.type !== 'text' || block.text.length <= PAGE) continue
    results.push({ index, name, message, text: block.text, recovering })
    total += block.text.length
  }
  return total >= MIN_TOTAL ? results : results.filter(item => item.recovering)
}

// Keep each Unicode scalar intact when returning adjacent pages.
function boundary(text: string, index: number): number {
  const unit = text.charCodeAt(index)
  return unit >= 0xdc00 && unit <= 0xdfff ? index - 1 : index
}

// A page can start or end partway through an output line. Limit the index
// so a very large result cannot consume the space saved by its preview.
function pageGuide(text: string, pages: number): string {
  if (pages > 12 || !text.includes('\n')) return ''
  const spans: string[] = []
  let at = 0
  let line = 1
  for (let page = 1; page <= pages; ++page) {
    const end = Math.min(text.length, boundary(text, page * PAGE))
    const first = line
    for (; at < end; ++at) if (text.charCodeAt(at) === 10) ++line
    const last = text.charCodeAt(end - 1) === 10 ? line - 1 : line
    spans.push(`${page}=${first}-${last}`)
  }
  return ' Output lines by page: ' + spans.join(', ') + '.'
}

// Preserve passages matching identifiers and phrases in the latest explicit
// question. Bound both the number of scans and the size of each preview.
function questionTerms(question: string): string[] {
  const terms = new Set<string>()
  for (const [word] of question.slice(-1024).matchAll(/[a-zA-Z0-9_-]{2,}|[\p{Script=Han}]{4,}/gu)) {
    if (/^\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word)
      for (let i = 0; i + 4 <= chars.length && terms.size < 24; ++i) terms.add(chars.slice(i, i + 4).join(''))
    } else if (word.length <= 80 && (word.length >= 4 || /^[A-Z][A-Z0-9]+$/.test(word))) terms.add(word)
    if (terms.size >= 24) break
  }
  return [...terms]
}

function excerptAt(text: string, match: number, length: number): string {
  let page = Math.floor(match / PAGE) + 1
  if (match >= boundary(text, page * PAGE)) ++page
  const start = boundary(text, Math.max(0, match - 180))
  const end = boundary(text, match + length + 180)
  return '[Page ' + String(page) + '] ' + text.slice(start, end)
}

// If the question matches many different passages, keep the full result
// rather than choosing a potentially misleading subset of the matches.
function questionExcerpts(text: string, terms: string[]): string | undefined {
  const hits: number[] = []
  for (const term of terms) {
    for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + term.length)) {
      if (hits.some(hit => Math.abs(hit - at) < 100)) continue
      if (hits.length === 3) return
      hits.push(at)
    }
  }
  return hits.sort((a, b) => a - b).map(at => '\n' + excerptAt(text, at, 0)).join('')
}

// Match the original result literally. Never open a file or issue a new search.
function findExcerpts(text: string, term: string): string {
  const excerpts: string[] = []
  let match = text.indexOf(term)
  while (match >= 0 && excerpts.length < 4) {
    excerpts.push(excerptAt(text, match, term.length))
    match = text.indexOf(term, match + term.length + 180)
  }
  if (!excerpts.length) return 'No exact match in this result. Try a shorter term or a page.'
  if (match >= 0) excerpts.push('[More matches. Use a more specific term or a page.]')
  return excerpts.join('\n')
}

/**
 * Retain call/result pairs and replace only old searches that can be recalled in this step.
 * @param messages - active request history, never modified.
 * @param tools - tools declared for this request.
 * @param through - last tool result of a failed account request, if still visible.
 * @returns the original history or a shallow copy with bounded previews.
 */
export function projectSearchHistory(messages: RequestMessage[], tools?: readonly ToolSchema[], through?: MessageId): RequestMessage[] {
  if (!tools?.some(tool => tool.name === RECALL && !tool.deferLoading)) return messages
  let projected: RequestMessage[] | undefined
  const last = messages.findLast(message => message.role === 'user' && message.source?.kind === 'user')
  const question = last?.content.filter(block => block.type === 'text').map(block => block.text).join(' ') ?? ''
  const terms = questionTerms(question)
  // An indirect reference such as "that number" may contain no words from
  // the result. Prefer the original text when we cannot locate its subject.
  const refersBack = /前面|上面|之前|先前|刚才|刚刚|此前|上次|上文|前文|上一轮|那[个条份些组项笔]/.test(question)
    || /\b(?:earlier|previous|above|that one|that number|last time)\b/i.test(question)
  for (const { index, name, message, text, recovering } of oldSearches(messages, 2, through)) {
    if (!tools.some(tool => tool.name === name && !tool.deferLoading)) continue
    const relevant = questionExcerpts(text, terms)
    if (!recovering && (relevant === undefined || (!relevant && refersBack))) continue
    const pages = Math.ceil(text.length / PAGE)
    const notice = '[Earlier ' + name + ' result shortened. Verify omitted details with ' + RECALL
      + ' using id=' + JSON.stringify(message.id) + ' and a short literal query or page=1..' + String(pages) + '.' + pageGuide(text, pages) + ']'
    const excerpt = text.slice(0, boundary(text, 640)) + '\n' + notice + (relevant ?? '') + '\n' + text.slice(boundary(text, text.length - 256))
    projected ??= messages.slice()
    projected[index] = { ...message, content: [{ type: 'text', text: excerpt }] }
  }
  return projected ?? messages
}

/**
 * Offer paged access to visible searches only in the originating agent's own history.
 * @param ctx - provider plugin context.
 * @param provider - account provider id.
 * @param recovery - read the last affected result for this session, if any.
 */
export function installSearchRecall(ctx: Context, provider: string, recovery?: (session: Session) => MessageId | undefined): void {
  ctx.inject(['agents', 'tools'], async (scope) => {
    const [{ defineTool, ToolArgsError, ToolContextUnavailableError }, { AgentToolRegistry }] = await Promise.all([
      import('@deepseek-ai/dsh-tools'),
      import('@deepseek-ai/dsh-tools/pipeline'),
    ])
    const registry = new AgentToolRegistry()
    scope.effect(() => registry.register(defineTool({
      name: RECALL,
      description: 'Read a shortened retrieval result by its displayed id. Prefer a short exact query for a fact or one page for a known line range. Does not rerun the search.',
      parameters: {
        id: { type: 'string', required: true },
        query: { type: 'string', description: 'Case-sensitive literal from the result. Returns up to four excerpts.' },
        page: { type: 'integer', description: 'One-based page number. Use either query or page.' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, text: string) => [{ type: 'text', text }],
      },
      isConcurrencySafe: () => true,
      execute({ id, page, query }, exec) {
        const agent = exec.agent
        if (!agent || !exec.toolStep || exec.parent || agent.session.requestContext()?.provider !== provider) {
          throw new ToolContextUnavailableError('Recall requires a direct account conversation step.')
        }
        const result = oldSearches(agent.session.deriveMessages(), 2, recovery?.(agent.session)).find(item => item.message.id === id)
        const source = result && scope.tools.get(result.name, agent)
        if (!result || !source || !exec.toolStep.declares(source)) {
          throw new ToolArgsError(['Search unavailable in the current session. Check the original source.'])
        }
        if (query !== undefined) {
          if (page !== undefined) throw new ToolArgsError(['Choose either query or page.'])
          const term = query.trim()
          if (!term || term.length > 160) throw new ToolArgsError(['Provide a literal search term of 1 to 160 characters.'])
          return Promise.resolve(findExcerpts(result.text, term))
        }
        const pages = Math.ceil(result.text.length / PAGE)
        if (page === undefined || !Number.isSafeInteger(page) || page < 1 || page > pages) throw new ToolArgsError(['Invalid search result page.'])
        const start = boundary(result.text, (page - 1) * PAGE)
        const end = boundary(result.text, page * PAGE)
        return Promise.resolve(result.text.slice(start, end))
      },
    })), 'qingclaw.search-recall')
    scope.tools.include(registry)
    scope.on('session/event', (session, event) => {
      if (event.type !== 'turn/start' && event.type !== 'step/end') return
      const agent = scope.agents.get(session.id)
      if (!agent || agent.session !== session) return
      // A selection during streaming applies to the next step. Keep the
      // current declaration until its calls finish, then withdraw on switch.
      if (event.type === 'step/end') {
        if (agent.model.current()?.provider !== provider) registry.set(agent, [])
        return
      }
      const enable = agent.model.current()?.provider === provider
        && oldSearches(session.deriveMessages(), 1, recovery?.(session)).some(item => scope.tools.get(item.name, agent))
      registry.set(agent, enable ? [RECALL] : [])
    })
  })
}
