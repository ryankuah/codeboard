// Inline & board-level AI agent runner for canvas questions, direct HTML card generation/editing,
// live HTML/API widget authoring, and cross-card relationship/tag updates.
import type { Board, CanvasElement, ElementGraphInfo, ElementKind, QuestionMessage } from './canvas-model.ts'
import { ensureHtmlBody, htmlToPlainText } from './html-codec.ts'
import type { Connection } from './model.ts'

type AgentReply<T = unknown> = { ok: boolean; value?: T; error?: string }
type RawAgent = { call: (op: string, args?: Record<string, unknown>) => Promise<AgentReply> }

const rawAgent = () => (globalThis as { agent?: RawAgent }).agent

async function agentCall<T>(op: string, args?: Record<string, unknown>): Promise<T> {
  const a = rawAgent()
  if (!a) throw new Error('Agent bridge is unavailable.')
  const res = await a.call(op, args)
  if (!res.ok) throw new Error(res.error || 'Agent call failed.')
  return res.value as T
}

export type BoardActionResult = {
  summary: string
  title?: string
  kind?: ElementKind
  width?: number
  body?: string
  createElements?: Array<{
    id?: string
    title: string
    kind?: ElementKind
    width?: number
    body: string
  }>
  updateElements?: Array<{
    id: string
    title?: string
    body: string
  }>
}

function buildBoardIndex(board: Board, graph: Map<string, ElementGraphInfo>): string {
  const active = board.elements.filter((e) => !e.archived)
  if (!active.length) return '(Empty board)'
  return active
    .map((el) => {
      const info = graph.get(el.id)
      const tags = info?.derivedTags.length ? ` | tags: [${info.derivedTags.join(', ')}]` : ''
      const out = info?.outgoing.length
        ? ` | links: ${info.outgoing
            .slice(0, 6)
            .map((r) => `${r.relationship ? `${r.relationship}->` : ''}${r.toId}`)
            .join(', ')}`
        : ''
      const snippet = htmlToPlainText(el.body).slice(0, 120)
      return `- id: ${el.id} | title: "${el.title}"${tags}${out}${snippet ? ` | snippet: ${snippet}` : ''}`
    })
    .join('\n')
}

function buildElementContext(
  board: Board,
  element: CanvasElement,
  graph: Map<string, ElementGraphInfo>,
): string {
  const info = graph.get(element.id)
  const byId = new Map(board.elements.filter((e) => !e.archived).map((e) => [e.id, e]))
  const lines: string[] = [
    `Board: ${board.name}`,
    ...(board.codebasePath ? [`Linked codebase (read-only): ${board.codebasePath}`] : []),
    `Current element: "${element.title}" (id: ${element.id})`,
  ]
  if (info?.derivedTags.length) {
    lines.push(`Derived tags: ${info.derivedTags.join(', ')}`)
  }
  if (info?.incoming.length) {
    lines.push(
      'Incoming relationships:',
      ...info.incoming.map((r) => `  - ${r.relationship || 'linked from'}: ${r.fromTitle} (id: ${r.fromId})`),
    )
  }
  if (info?.outgoing.length) {
    lines.push(
      'Outgoing links:',
      ...info.outgoing.map((r) => `  - ${r.relationship || 'links to'}: ${r.toTitle} (id: ${r.toId})`),
    )
  }

  lines.push('', 'Active board index (all non-archived nodes):', buildBoardIndex(board, graph))

  const neighborIds = new Set<string>([
    ...(info?.incoming.map((r) => r.fromId) ?? []),
    ...(info?.outgoing.map((r) => r.toId) ?? []),
  ])
  if (neighborIds.size) {
    lines.push('', 'Connected neighbor details:')
    for (const nid of [...neighborIds].slice(0, 8)) {
      const n = byId.get(nid)
      if (!n) continue
      const snippet = htmlToPlainText(n.body).slice(0, 320)
      lines.push(`- [${n.title} (id: ${n.id})]: ${snippet}${snippet.length >= 320 ? '…' : ''}`)
    }
  }

  const prevPrompts = (element.promptHistory ?? []).filter((p) => p.status === 'done').slice(-6)
  if (prevPrompts.length) {
    lines.push(
      '',
      'Previous prompts on this card:',
      ...prevPrompts.map((p) => `- User: "${p.prompt}" -> ${p.summary}`),
    )
  }

  lines.push('', 'Current element HTML:', '```html', ensureHtmlBody(element.body), '```')
  return lines.join('\n')
}

export function buildQuestionPrompt({
  board,
  element,
  graph,
  selectedText,
  history,
  question,
}: {
  board: Board
  element: CanvasElement
  graph: Map<string, ElementGraphInfo>
  selectedText?: string
  history?: QuestionMessage[]
  question: string
}): string {
  const parts = [
    'MODE: CANVAS_QUESTION',
    'You are an assistant helping the user understand their notes board and linked codebase.',
    'Do NOT edit or create any files on disk. Answer concisely and clearly in Markdown.',
    '',
    buildElementContext(board, element, graph),
  ]
  if (selectedText?.trim()) {
    parts.push('', `Highlighted text: "${selectedText.trim()}"`)
  }
  if (history?.length) {
    parts.push(
      '',
      'Previous Q&A on this highlighted text:',
      ...history.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`),
    )
  }
  parts.push('', `User question:\n${question.trim()}`)
  return parts.join('\n')
}

export function buildBoardActionPrompt({
  board,
  element,
  graph,
  selectedText,
  instruction,
  isNewCard,
}: {
  board: Board
  element: CanvasElement
  graph: Map<string, ElementGraphInfo>
  selectedText?: string
  instruction: string
  isNewCard?: boolean
}): string {
  const parts = [
    'MODE: CANVAS_BOARD_ACTION',
    'You are building and updating rich, directly-editable HTML elements on the user’s visual codebase canvas.',
    'Do NOT modify any files in the codebase on disk — inspect the codebase read-only if helpful, then return structured JSON.',
    '',
    'HTML FORMAT & DESIGN SYSTEM (everything inside card bodies is directly editable by the user):',
    '- Use clean semantic HTML: <h3>, <h4>, <p>, <ul>, <ol>, <blockquote>, <pre><code>, and editable <table><thead><tr><th><p>...</p></th></tr></thead><tbody><tr><td><p>...</p></td></tr></tbody></table>.',
    '- Inline links & automatic relationship tagging:',
    '  <a data-canvas-link="true" href="el:TARGET_ID" data-target-id="TARGET_ID" data-rel="RELATIONSHIP">Label</a>',
    '  * Linking from a container card (e.g. "Toddler Stage") with data-rel="part of" and from a type/list card (e.g. "Events") with data-rel="is a" automatically derives composite tags (e.g. "Toddler Event") on the target nodes!',
    '  * When asked to list/group existing nodes (e.g. "give me a list of all events"), link to the matching existing node IDs from the Active board index with data-rel="is a" (or another fitting relationship) so they are tagged automatically.',
    '  * Preserve existing data-canvas-link and data-qa attributes unless asked to remove them.',
    '- Built-in visual blocks:',
    '  * Timeline: <div data-type="canvas-viz" data-kind="timeline" data-raw="0 mo | Label | el:target-id&#10;6 mo | Next |"></div>',
    '  * Bar chart: <div data-type="canvas-viz" data-kind="bar" data-raw="Label A | 10&#10;Label B | 6"></div>',
    '  * Flow: <div data-type="canvas-viz" data-kind="flow" data-raw="Step A -> Step B : note"></div>',
    '  * Video: <div data-type="canvas-video" data-src="https://youtube.com/..." data-title="Demo"></div>',
    '  * Live interactive HTML / API widget (runs in sandboxed iframe with dark theme CSS vars --card/--border/--primary/--chart-1..6, plus window.codeboard.fetch(url) for CORS-free live API calls and window.codeboard.peek(id) to open linked cards):',
    '    <div data-type="live-widget" data-title="Widget Title" data-height="240" data-code="...escaped html+style+script..."></div>',
    '',
    isNewCard
      ? 'This card was just placed on the canvas. Give it a crisp, descriptive `title`, appropriate `kind` ("chart" for tables/charts, "concept" for category/list nodes, "note" otherwise), and polished HTML `body`.'
      : 'Update this card (and optionally `updateElements` / `createElements` if the request implies creating linked nodes or propagating changes to affected cards on the board).',
    '',
    buildElementContext(board, element, graph),
  ]
  if (selectedText?.trim()) {
    parts.push('', `Focused highlighted text: "${selectedText.trim()}"`)
  }
  parts.push(
    '',
    `User request:\n${instruction.trim()}`,
    '',
    'Return ONLY a JSON object between exact markers:',
    '<<<BOARD_ACTION>>>',
    '{',
    '  "summary": "Short 1-line summary of what changed",',
    '  "title": "Optional updated title for current card",',
    '  "kind": "note | chart | concept",',
    '  "width": 520,',
    '  "body": "<p>Full updated HTML body for current card</p>",',
    '  "createElements": [],',
    '  "updateElements": []',
    '}',
    '<<<END_BOARD_ACTION>>>',
  )
  return parts.join('\n')
}

export function extractEditedBody(rawReply: string): string {
  const marked = /<<<UPDATED_ELEMENT>>>\s*\n?([\s\S]*?)\n?\s*<<<END_ELEMENT>>>/.exec(rawReply)
  if (marked) return marked[1].trim()
  const fenced = /^```(?:html|markdown|md)?\s*\n([\s\S]*?)\n```\s*$/m.exec(rawReply.trim())
  if (fenced) return fenced[1].trim()
  return rawReply.trim()
}

export function extractBoardAction(rawReply: string): BoardActionResult {
  const marked = /<<<BOARD_ACTION>>>\s*\n?([\s\S]*?)\n?\s*<<<END_BOARD_ACTION>>>/.exec(rawReply)
  const jsonCandidate = marked
    ? marked[1].trim()
    : /^```(?:json)?\s*\n(\{[\s\S]*?\})\n```\s*$/m.exec(rawReply.trim())?.[1]?.trim()

  if (jsonCandidate) {
    try {
      const parsed = JSON.parse(jsonCandidate) as Record<string, unknown>
      const createElements = Array.isArray(parsed.createElements)
        ? parsed.createElements
            .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && typeof (x as Record<string, unknown>).title === 'string'))
            .map((x) => ({
              id: typeof x.id === 'string' && x.id.trim() ? x.id.trim() : undefined,
              title: String(x.title).trim(),
              kind: x.kind === 'chart' || x.kind === 'concept' || x.kind === 'note' ? (x.kind as ElementKind) : undefined,
              width: typeof x.width === 'number' && Number.isFinite(x.width) ? Math.max(260, Math.min(960, Math.round(x.width))) : undefined,
              body: ensureHtmlBody(String(x.body ?? '')),
            }))
        : undefined
      const updateElements = Array.isArray(parsed.updateElements)
        ? parsed.updateElements
            .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && typeof (x as Record<string, unknown>).id === 'string'))
            .map((x) => ({
              id: String(x.id).trim(),
              title: typeof x.title === 'string' && x.title.trim() ? x.title.trim() : undefined,
              body: ensureHtmlBody(String(x.body ?? '')),
            }))
        : undefined
      return {
        summary: typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : 'Updated card',
        title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : undefined,
        kind: parsed.kind === 'chart' || parsed.kind === 'concept' || parsed.kind === 'note' ? (parsed.kind as ElementKind) : undefined,
        width: typeof parsed.width === 'number' && Number.isFinite(parsed.width) ? Math.max(260, Math.min(960, Math.round(parsed.width))) : undefined,
        body: typeof parsed.body === 'string' ? ensureHtmlBody(parsed.body) : undefined,
        createElements: createElements?.length ? createElements : undefined,
        updateElements: updateElements?.length ? updateElements : undefined,
      }
    } catch {
      /* fall through to body extraction */
    }
  }

  const fallbackBody = ensureHtmlBody(extractEditedBody(rawReply))
  return {
    summary: 'Updated card',
    body: fallbackBody,
  }
}

async function runAgentTurn({
  connection,
  message,
  codebasePath,
}: {
  connection: Connection
  message: string
  codebasePath?: string
}): Promise<string> {
  const started = await agentCall<{ threadId: string; runId: string }>('start', {
    requestId: crypto.randomUUID(),
    planDir: codebasePath || '',
    readOnly: true,
    connection,
    message,
  })
  const threadId = started.threadId
  const deadline = Date.now() + 5 * 60_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 350))
    const shown = await agentCall<{
      thread: { status: string; activeRunId?: string | null }
      messages: Array<{ role: string; text: string; runId?: string }>
    }>('show', { thread: threadId, messages: 10 })
    const status = shown.thread?.status
    if (status === 'running') continue
    const reply = [...(shown.messages ?? [])].reverse().find((m) => m.role === 'assistant')?.text?.trim() || ''
    if (status === 'failed') {
      throw new Error(reply || 'AI agent run failed.')
    }
    if (!reply) throw new Error('AI agent returned an empty response.')
    return reply
  }
  await agentCall('cancel', { thread: threadId }).catch(() => {})
  throw new Error('AI agent timed out.')
}

export async function runCanvasQuestion(args: {
  connection: Connection
  board: Board
  element: CanvasElement
  graph: Map<string, ElementGraphInfo>
  selectedText?: string
  history?: QuestionMessage[]
  question: string
}): Promise<string> {
  const message = buildQuestionPrompt(args)
  return runAgentTurn({
    connection: args.connection,
    message,
    codebasePath: args.board.codebasePath,
  })
}

export async function runCanvasBoardAction(args: {
  connection: Connection
  board: Board
  element: CanvasElement
  graph: Map<string, ElementGraphInfo>
  selectedText?: string
  instruction: string
  isNewCard?: boolean
}): Promise<BoardActionResult> {
  const message = buildBoardActionPrompt(args)
  const raw = await runAgentTurn({
    connection: args.connection,
    message,
    codebasePath: args.board.codebasePath,
  })
  return extractBoardAction(raw)
}
