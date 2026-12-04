// Inline AI agent runner for canvas questions and element edits.
// Uses the configured local CLI connection (Codex / Claude Code) in read-only mode over any linked codebase.
import type { Board, CanvasElement, ElementGraphInfo, QuestionMessage } from './canvas-model'
import type { Connection } from './model'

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

function buildElementContext(
  board: Board,
  element: CanvasElement,
  graph: Map<string, ElementGraphInfo>,
): string {
  const info = graph.get(element.id)
  const byId = new Map(board.elements.map((e) => [e.id, e]))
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

  // Include compact summaries of directly linked neighbor elements for cross-card understanding.
  const neighborIds = new Set<string>([
    ...(info?.incoming.map((r) => r.fromId) ?? []),
    ...(info?.outgoing.map((r) => r.toId) ?? []),
  ])
  if (neighborIds.size) {
    lines.push('', 'Connected elements on the board:')
    for (const nid of [...neighborIds].slice(0, 8)) {
      const n = byId.get(nid)
      if (!n) continue
      const snippet = n.body.replace(/\s+/g, ' ').trim().slice(0, 320)
      lines.push(`- [${n.title} (id: ${n.id})]: ${snippet}${n.body.length > 320 ? '…' : ''}`)
    }
  }

  lines.push('', 'Current element Markdown:', '```markdown', element.body, '```')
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

export function buildEditPrompt({
  board,
  element,
  graph,
  selectedText,
  instruction,
}: {
  board: Board
  element: CanvasElement
  graph: Map<string, ElementGraphInfo>
  selectedText?: string
  instruction: string
}): string {
  const parts = [
    'MODE: CANVAS_EDIT',
    'You are editing ONE element on the user’s codebase notes canvas.',
    'Do NOT modify any files in the codebase on disk — inspect the codebase read-only if helpful, then output the updated Markdown body for this element.',
    'Preserve existing inline element hyperlinks `[label](el:target-id "relationship")` and Q&A highlights `[label](qa:id)` unless the user asks to remove or change them.',
    'Supported rich formats inside the Markdown body: standard tables, ```timeline blocks (`Age | Label | el:id`), ```bar blocks (`Label | Number`), and ```flow blocks (`A -> B : note`).',
    '',
    buildElementContext(board, element, graph),
  ]
  if (selectedText?.trim()) {
    parts.push('', `Focused highlighted text: "${selectedText.trim()}"`)
  }
  parts.push(
    '',
    `Edit request:\n${instruction.trim()}`,
    '',
    'Return ONLY the updated full Markdown body for this element between exact markers:',
    '<<<UPDATED_ELEMENT>>>',
    '...updated markdown body here...',
    '<<<END_ELEMENT>>>',
  )
  return parts.join('\n')
}

export function extractEditedBody(rawReply: string): string {
  const marked = /<<<UPDATED_ELEMENT>>>\s*\n?([\s\S]*?)\n?\s*<<<END_ELEMENT>>>/.exec(rawReply)
  if (marked) return marked[1].trim()
  const fenced = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/m.exec(rawReply.trim())
  if (fenced) return fenced[1].trim()
  return rawReply.trim()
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

export async function runCanvasEdit(args: {
  connection: Connection
  board: Board
  element: CanvasElement
  graph: Map<string, ElementGraphInfo>
  selectedText?: string
  instruction: string
}): Promise<string> {
  const message = buildEditPrompt(args)
  const raw = await runAgentTurn({
    connection: args.connection,
    message,
    codebasePath: args.board.codebasePath,
  })
  return extractEditedBody(raw)
}
