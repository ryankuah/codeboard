import { defaultViewerFor, getCardCore, isFileViewer, viewerOfFileCard } from './cards.ts'
import { htmlToPlainText, markdownToHtml } from './html.ts'

// Codeboard: each project is a repo-backed board of unified Cards (threads, documents,
// interactive HTML elements, live browsers, terminals, images, videos, and future registered cards)
// plus freehand drawings. Any card can host child cards in an attached toggleable sidebar pane.

export const FRAME_H = 800
export const ROW_GAP = 80

// Default card widths on the board (cards can be resized).
export const NODE_THREAD_W = 640
export const NODE_FORK_W = 460
const NODE_DOC_W = 708
export const NODE_MEDIA_W = 540
export const NODE_BROWSER_W = 960
export const NODE_BROWSER_MOBILE_W = 410
export const NODE_TERMINAL_W = 640
export const NODE_DEVTOOLS_W = 540
export const NODE_H = 500

export type Project = {
  id: string
  name: string
  codebasePath?: string
  createdAt: number
  updatedAt: number
}

export type BuiltinCardKind =
  | 'thread'
  | 'doc'
  | 'html'
  | 'image'
  | 'video'
  | 'browser'
  | 'terminal'
  | 'devtools'
  | 'device'
  | 'code'
  | 'pdf'
  | 'sheet'
  | 'docx'
  | 'slides'
  | 'audio'
  /** A view of a file; how it's shown (doc, code, pdf, sheet, image, video…) is its viewer, see cardKind(). */
  | 'file'
export type CardKind = BuiltinCardKind | (string & {})

export type BrowserProps = {
  url: string
  viewportPreset?: 'desktop' | 'mobile'
  /** User approved agent browser control on external (non-localhost) URLs. */
  allowAgentControl?: boolean
}

export type TerminalProps = {
  cwd?: string
  /** Run once when the terminal first starts (a dev-server button, an agent's terminal_open). */
  command?: string
  /** Typed at the first prompt but not run (a command dragged out of a reply onto the board); cleared once placed. */
  draft?: string
}

/** The simulator or emulator a device card shows. */
export type DeviceProps = {
  deviceId?: string
  platform?: 'ios' | 'android'
  deviceName?: string
  osVersion?: string
}

export type MessageRef = {
  /** UTF-16 offset of the inline title in the message. Older attachments have no offset. */
  offset?: number
  kind: 'card' | 'artifact' | 'thread' | 'drawing'
  id: string
  title: string
  /** For device cards: the device the user is watching, so the agent drives that one. */
  device?: { id: string; platform: 'ios' | 'android'; name?: string }
  cardKind?: CardKind
  /** Legacy alias for cardKind. */
  artifactKind?: CardKind
  /** Asset filename inside .codeboard/assets/ (for drawing snapshots or media). */
  asset?: string
  /** Optional text summary for drawing selections. */
  summary?: string
  /** Image card refs: file name in .codeboard/assets/ of a copy with the user's marks drawn on it. */
  marked?: string
}

export type ToolCategory = 'read' | 'edit' | 'command' | 'search' | 'web' | 'mcp' | 'subagent'
export type TraceItemStatus = 'pending' | 'running' | 'completed' | 'failed' | 'interrupted' | 'declined'

export type PlanTask = {
  id: string
  text: string
  status: 'pending' | 'running' | 'completed'
}

export type ApprovalOption = {
  id: string
  label: string
  decision: 'accept' | 'acceptForSession' | 'decline' | 'cancel'
  warning?: string
}

export type UserQuestionOption = {
  id?: string
  label: string
  description?: string
}

export type UserQuestion = {
  id: string
  header?: string
  question: string
  options?: UserQuestionOption[]
  multiSelect?: boolean
  allowCustomAnswer?: boolean
}

export type TraceItem =
  | { id: string; kind: 'text'; text: string; streaming?: boolean; at?: number }
  | { id: string; kind: 'reasoning'; title?: string; text: string; streaming?: boolean; at?: number }
  | {
      id: string
      kind: 'tool'
      category: ToolCategory
      name: string
      title?: string
      status: TraceItemStatus
      input?: string
      output?: string
      exitCode?: number
      filePath?: string
      /** A native subagent's step: the id of the subagent tool item it belongs to (shown nested under it). */
      parentId?: string
      at?: number
    }
  | { id: string; kind: 'plan'; title?: string; tasks: PlanTask[]; explanation?: string; at?: number }
  | {
      id: string
      kind: 'fileChange'
      path: string
      operation?: 'add' | 'edit' | 'delete' | 'move'
      patch?: string
      additions?: number
      deletions?: number
      status: TraceItemStatus
      parentId?: string
      at?: number
    }
  | {
      id: string
      kind: 'request'
      requestId: string
      requestKind: 'approval' | 'question'
      toolCategory?: ToolCategory
      title: string
      detail?: string
      command?: string
      reason?: string
      options?: ApprovalOption[]
      questions?: UserQuestion[]
      status: 'pending' | 'resolved' | 'cancelled'
      resolution?: string
      at?: number
    }
  | {
      id: string
      kind: 'notice'
      noticeKind: 'compaction' | 'retry' | 'rate_limit' | 'info' | 'warning'
      title: string
      detail?: string
      status?: TraceItemStatus
      beforeTokens?: number
      afterTokens?: number
      at?: number
    }

export type TurnUsage = {
  inputTokens?: number
  cachedInputTokens?: number
  cacheCreationTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  contextWindow?: number
}

export type Message = {
  skillPaths?: string[]
  id: string
  role: 'user' | 'agent'
  /** Markdown. */
  text: string
  at: number
  /** Agent replies only. Unset once the reply is in. */
  status?: 'running' | 'failed' | 'cancelled'
  error?: string
  /** Structured trace items (text, reasoning, tool, plan, fileChange, request, notice). */
  items?: TraceItem[]
  /** Turn timing and model/token telemetry. */
  startedAt?: number
  finishedAt?: number
  usage?: TurnUsage
  model?: string
  /** A user message about a passage of a document or reply. */
  quote?: string
  /** Cards or drawings referenced by this message. */
  refs?: MessageRef[]
  /** This reply wrote or updated a doc or HTML card. */
  wroteArtifact?: boolean
  wroteArtifactKind?: 'doc' | 'html'
  /** Provider-native message / turn IDs for exact-message session forking. */
  providerMessageId?: string
  providerTurnId?: string
  /** Repo-relative file paths edited during this reply. */
  changedFiles?: string[]
  /** Cards the agent made during this reply (card_create, terminal_open, browser_open); the reply links to them. */
  createdCards?: string[]
  /** A user-side message Codeboard sent to wake the thread: delegated tasks that finished (shown as a notice). */
  wake?: { tasks: { id: string; title: string; status: TaskStatus }[] }
}

export type TaskStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export type Fork = (
  | { threadId: string; messageId: string; cardId?: never }
  | { cardId: string; threadId?: never; messageId?: never }
) & {
  quote: string
  /** Highlighted text is already rendered. Do not interpret it again as Markdown. */
  plainText?: boolean
  /** Provider-native message or turn id at the fork point. */
  providerMessageId?: string
  providerTurnId?: string
}

export type Draft = { text: string; refs?: MessageRef[] }
export type QueuedMessage = Draft & { id: string; quote?: string; skillPath?: string }

export type ThreadProps = {
  widgetCards?: Record<string, string>
  cleared?: boolean
  hideWorkHistory?: boolean
  draft?: Draft
  queue?: QueuedMessage[]
  /** Only this reply can advance the queue automatically. */
  queueAfter?: string
  messages: Message[]
  /** The agent session the chat runs in, and the CLI/SDK session id behind it. */
  agentThread?: string
  agentSession?: string
  /** Provider kind that created `agentSession` (so forks use the right provider API). */
  agentProvider?: 'codex' | 'claude' | 'antigravity'
  /** Set on forks: where it came from, and optional fallback context for legacy pre-SDK messages. */
  forkOf?: Fork
  context?: string
  /** Set on a thread another thread delegated work to (MCP delegate_task). */
  task?: DelegatedTask
  /** The agent this thread runs on when it isn't the app's current one (a delegated task's target). */
  agentConnection?: AgentTarget
}

/** Which agent a thread runs on: a provider, and optionally a model and thinking level. */
export type AgentTarget = { provider: 'codex' | 'claude' | 'antigravity'; model?: string; effort?: '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' }

export type DelegatedTask = {
  /** The thread that delegated it; it's woken when the task settles. */
  parentId: string
  prompt: string
  /** 'wait': the parent's tool call waited for the result (no wake unless the wait ran out). */
  mode: 'async' | 'wait'
  startedAt: number
  /** Stopped with task_cancel (or by the user). */
  cancelled?: boolean
  /** The parent was told how it ended (woken, or the result came back to a waiting call). */
  reported?: boolean
}

export { cardIdFromLink, cardLink, extractCardLinks } from './links.ts'

export type CardStatusBadge = {
  label: string
  tone?: 'neutral' | 'ok' | 'warn' | 'error'
}

export type Card = {
  id: string
  kind: CardKind
  title: string
  /** Document text as HTML (for 'doc') or HTML source (for 'html'; synced to .codeboard/elements/<id>/index.html). */
  body: string
  /** Set on documents whose text is HTML. */
  format?: 'html'
  /** Filename inside .codeboard/assets/ for 'image' | 'video'. */
  asset?: string
  /** Repo-relative path to the HTML file (e.g. .codeboard/elements/<id>/index.html). */
  htmlFile?: string
  /** Last live context published by an HTML element via window.codeboard.setContext(). */
  liveContext?: string
  /** Live status badge published by an HTML element via window.codeboard.setStatus(). */
  statusBadge?: CardStatusBadge
  /** Extensible per-card-type configuration & payload bag (ThreadProps, BrowserProps, TerminalProps, etc.). */
  props?: Record<string, unknown>
  /** Parent card id when nested as an attached subcard of another card. */
  parentId?: string
  /** Subcard is permanently bound to its parent (e.g. Browser DevTools) and cannot be dragged out or picked up. */
  lockedToParent?: boolean
  /** Place among its parent's tabs once tabs were reordered by hand (unset: by when it was made, after ordered ones). */
  tabOrder?: number
  /** Legacy mirror of "the side panel is open" (the panel is open while activeChildId is set). */
  sidebarOpen?: boolean
  /** Child card id currently displayed in the card's attached side panel (unset: the panel is closed). */
  activeChildId?: string
  /** The subcard that was open when the panel was last closed; reopening shows it again. */
  lastChildId?: string
  /** Archived cards leave the board and appear under Archived in the project sidebar. */
  archived?: boolean
  /** Top-left corner on the board (for top-level cards). */
  x: number
  y: number
  /** Card size set by resizing it. */
  cardW?: number
  cardH?: number
  createdAt: number
  updatedAt: number
}

export type DrawingKind = 'freehand' | 'rect' | 'ellipse' | 'arrow' | 'text'

export type DrawingShape = {
  id: string
  kind: DrawingKind
  /** Board coordinates. */
  x: number
  y: number
  w?: number
  h?: number
  /** Board coordinates for freehand strokes and arrows. */
  points?: { x: number; y: number }[]
  text?: string
  fontSize?: number
  color: string
  strokeWidth: number
  createdAt: number
}

export type Board = {
  version: 5
  projectId: string
  updatedAt: number
  cards: Card[]
  drawings: DrawingShape[]
}

export function newId(prefix = 'x'): string {
  const rnd = globalThis.crypto?.randomUUID?.().slice(0, 8) ?? Math.random().toString(36).slice(2, 10)
  return `${prefix}-${rnd}`
}

export function emptyBoard(projectId: string, now = Date.now()): Board {
  return { version: 5, projectId, updatedAt: now, cards: [], drawings: [] }
}

export function threadPropsOf(c: Card | undefined): ThreadProps {
  const p = (c?.props ?? {}) as Partial<ThreadProps>
  return {
    ...(p.widgetCards ? { widgetCards: p.widgetCards } : {}),
    ...(p.cleared ? { cleared: true } : {}),
    ...(p.hideWorkHistory === true ? { hideWorkHistory: true } : {}),
    ...(typeof p.draft?.text === 'string' ? { draft: p.draft } : {}),
    ...(Array.isArray(p.queue) && p.queue.length ? { queue: p.queue, queueAfter: p.queueAfter } : {}),
    messages: Array.isArray(p.messages) ? p.messages : [],
    ...(p.agentThread ? { agentThread: p.agentThread } : {}),
    ...(p.agentSession ? { agentSession: p.agentSession } : {}),
    ...(p.agentProvider ? { agentProvider: p.agentProvider } : {}),
    ...(p.forkOf ? { forkOf: p.forkOf } : {}),
    ...(p.context ? { context: p.context } : {}),
    ...(p.task ? { task: p.task } : {}),
    ...(p.agentConnection ? { agentConnection: p.agentConnection } : {}),
  }
}

export function terminalPropsOf(c: Card | undefined): TerminalProps {
  const p = (c?.props ?? {}) as Partial<TerminalProps>
  return {
    ...(typeof p.cwd === 'string' && p.cwd.trim() ? { cwd: p.cwd.trim() } : {}),
    ...(typeof p.command === 'string' && p.command.trim() ? { command: p.command.trim() } : {}),
    ...(typeof p.draft === 'string' && p.draft.trim() ? { draft: p.draft } : {}),
  }
}

export function devicePropsOf(c: Card | undefined): DeviceProps {
  const p = (c?.props ?? {}) as Partial<DeviceProps>
  return {
    ...(typeof p.deviceId === 'string' && p.deviceId ? { deviceId: p.deviceId } : {}),
    ...(p.platform === 'ios' || p.platform === 'android' ? { platform: p.platform } : {}),
    ...(typeof p.deviceName === 'string' && p.deviceName ? { deviceName: p.deviceName } : {}),
    ...(typeof p.osVersion === 'string' && p.osVersion ? { osVersion: p.osVersion } : {}),
  }
}

/** The device ref a device card contributes to a chat reference, if it has a device chosen. */
export function deviceRefOf(c: Card | undefined): MessageRef['device'] | undefined {
  const p = devicePropsOf(c)
  return p.deviceId && p.platform ? { id: p.deviceId, platform: p.platform, ...(p.deviceName ? { name: p.deviceName } : {}) } : undefined
}

export function normalizeRef(r: MessageRef): MessageRef {
  if (r.kind === 'drawing') return r
  const ck = r.cardKind ?? r.artifactKind ?? (r.kind === 'thread' ? 'thread' : 'doc')
  return {
    ...r,
    kind: 'card',
    cardKind: ck,
    artifactKind: ck,
  }
}

export function refCardKind(r: MessageRef): CardKind | undefined {
  if (r.kind === 'drawing') return undefined
  return r.cardKind ?? r.artifactKind ?? (r.kind === 'thread' ? 'thread' : 'doc')
}

function normalizeCardEntry(raw: Card): Card {
  const clean = { ...(raw as Card & { w?: unknown; h?: unknown; interactiveOnBoard?: unknown }) }
  delete clean.w
  delete clean.h
  delete clean.interactiveOnBoard
  const kind = clean.kind || 'doc'
  const base: Card = migrateFileCard({
    ...clean,
    kind,
    title: clean.title ?? 'Untitled',
    body: clean.body ?? '',
    x: Number.isFinite(clean.x) ? clean.x : 0,
    y: Number.isFinite(clean.y) ? clean.y : 0,
    createdAt: Number(clean.createdAt) || 0,
    updatedAt: Number(clean.updatedAt) || Number(clean.createdAt) || 0,
  })
  const spec = getCardCore(cardKind(base))
  return spec.normalize ? spec.normalize(base) : base
}

/**
 * Older boards stored one card kind per format (code, pdf, sheet, docx, slides, image, video, and docs with a file).
 * They're all file cards now; a card whose old kind isn't its file's default viewer keeps it as `props.viewer`.
 * Docs with no file yet (notes kept in board.json) stay 'doc' until they get a file.
 */
export function migrateFileCard(c: Card): Card {
  if (c.kind === 'file' || !isFileViewer(c.kind)) return c
  const file = (c.props as { file?: unknown } | undefined)?.file
  const name = typeof file === 'string' && file ? file : c.asset
  if (!name) return c
  const viewer = defaultViewerFor(name) === c.kind ? undefined : c.kind
  return { ...c, kind: 'file', props: { ...(c.props ?? {}), ...(viewer ? { viewer } : {}) } }
}

type LegacyV4Thread = {
  id: string
  title: string
  x: number
  y: number
  createdAt: number
  messages?: Message[]
  agentThread?: string
  agentSession?: string
  forkOf?: Fork
  archived?: boolean
  hidden?: boolean
  placed?: boolean
  cardW?: number
  cardH?: number
  context?: string
  artifactId?: string
}

type LegacyV4Artifact = {
  id: string
  kind?: CardKind
  title: string
  body?: string
  format?: 'html'
  asset?: string
  htmlFile?: string
  liveContext?: string
  props?: Record<string, unknown>
  x: number
  y: number
  cardW?: number
  cardH?: number
  createdAt: number
  updatedAt: number
}

function cleanParentLinks(cards: Card[]): Card[] {
  const byId = new Map(cards.map((c) => [c.id, c]))
  const fixed: Card[] = cards.map((c): Card => {
    if (!c.parentId) return c
    const parent = byId.get(c.parentId)
    if (!parent || parent.id === c.id || (!c.archived && parent.archived)) {
      const { parentId: _drop, ...rest } = c
      return rest
    }
    // Prevent cycles by walking up.
    const seen = new Set([c.id])
    let cur: Card | undefined = parent
    while (cur?.parentId) {
      if (seen.has(cur.parentId)) {
        const { parentId: _drop, ...rest } = c
        return rest
      }
      seen.add(cur.parentId)
      cur = byId.get(cur.parentId)
    }
    return c
  })
  // Ensure activeChildId points to an actual non-archived child.
  const kidsByParent = new Map<string, Card[]>()
  for (const c of fixed) {
    if (c.parentId && !c.archived) {
      kidsByParent.set(c.parentId, [...(kidsByParent.get(c.parentId) ?? []), c])
    }
  }
  return fixed.map((c) => {
    const kids = kidsByParent.get(c.id) ?? []
    if (c.activeChildId && !kids.some((k) => k.id === c.activeChildId)) {
      const nextActive = kids[0]?.id
      if (nextActive) return { ...c, activeChildId: nextActive }
      const { activeChildId: _drop, ...rest } = c
      return rest
    }
    return c
  })
}

export function normalizeBoard(raw: unknown, projectId: string): Board {
  const b = raw as { version?: number; updatedAt?: number; cards?: Card[]; threads?: LegacyV4Thread[]; artifacts?: LegacyV4Artifact[]; drawings?: DrawingShape[] } | null
  if (!b || (b.version !== 4 && b.version !== 5)) return emptyBoard(projectId)

  const drawings = Array.isArray(b.drawings) ? b.drawings : []

  if (b.version === 5) {
    const cards = cleanParentLinks((Array.isArray(b.cards) ? b.cards : []).map(normalizeCardEntry))
    return { version: 5, projectId, updatedAt: Number(b.updatedAt) || 0, cards, drawings }
  }

  // Migrate v4 ({ threads, artifacts }) → v5 ({ cards }).
  const artifacts = (Array.isArray(b.artifacts) ? b.artifacts : []).map((rawA): Card =>
    normalizeCardEntry({
      id: rawA.id,
      kind: rawA.kind ?? 'doc',
      title: rawA.title ?? 'Untitled',
      body: rawA.body ?? '',
      ...(rawA.format ? { format: rawA.format } : {}),
      ...(rawA.asset ? { asset: rawA.asset } : {}),
      ...(rawA.htmlFile ? { htmlFile: rawA.htmlFile } : {}),
      ...(rawA.liveContext ? { liveContext: rawA.liveContext } : {}),
      ...(rawA.props ? { props: rawA.props } : {}),
      x: rawA.x ?? 0,
      y: rawA.y ?? 0,
      ...(rawA.cardW ? { cardW: rawA.cardW } : {}),
      ...(rawA.cardH ? { cardH: rawA.cardH } : {}),
      createdAt: rawA.createdAt ?? 0,
      updatedAt: rawA.updatedAt ?? rawA.createdAt ?? 0,
    }),
  )

  const threads = (Array.isArray(b.threads) ? b.threads : []).map((rawT): Card => {
    const archived = Boolean(rawT.archived || rawT.hidden)
    const parentId = !rawT.placed ? rawT.forkOf?.threadId ?? rawT.artifactId : undefined
    const props: ThreadProps = {
      messages: Array.isArray(rawT.messages) ? rawT.messages : [],
      ...(rawT.agentThread ? { agentThread: rawT.agentThread } : {}),
      ...(rawT.agentSession ? { agentSession: rawT.agentSession } : {}),
      ...(rawT.forkOf ? { forkOf: rawT.forkOf } : {}),
      ...(rawT.context ? { context: rawT.context } : {}),
    }
    return normalizeCardEntry({
      id: rawT.id,
      kind: 'thread',
      title: rawT.title ?? 'New thread',
      body: '',
      props: props as unknown as Record<string, unknown>,
      ...(parentId ? { parentId } : {}),
      ...(archived ? { archived: true } : {}),
      x: rawT.x ?? 0,
      y: rawT.y ?? 0,
      ...(rawT.cardW ? { cardW: rawT.cardW } : {}),
      ...(rawT.cardH ? { cardH: rawT.cardH } : {}),
      createdAt: rawT.createdAt ?? 0,
      updatedAt: rawT.createdAt ?? 0,
    })
  })

  const cards = cleanParentLinks([...artifacts, ...threads])
  return { version: 5, projectId, updatedAt: Number(b.updatedAt) || 0, cards, drawings }
}

/**
 * What a card is, for everything that behaves per type (body, icon, width, agent tools): its kind, and for a file
 * card its viewer (doc, code, pdf, sheet, docx, slides, image, video, audio, or 'file' for anything else).
 */
export const cardKind = (c: Card | undefined): CardKind => (c?.kind === 'file' ? viewerOfFileCard(c) : (c?.kind ?? 'doc'))
export const cardOf = (b: Board, id: string | undefined) => (id ? b.cards.find((c) => c.id === id) : undefined)

export const isThreadCard = (c: Card | undefined): c is Card => Boolean(c && c.kind === 'thread')

/** Board card width (respects custom resize, mobile browser preset, or child pane width). */
export function cardNodeWidth(c: Card, asChild = false): number {
  if (c.cardW) return c.cardW
  const kind = cardKind(c)
  if (kind === 'browser' && c.props?.viewportPreset === 'mobile') return NODE_BROWSER_MOBILE_W
  const spec = getCardCore(kind)
  if (asChild) return spec.defaultChildWidth ?? Math.min(spec.defaultWidth, 520)
  return spec.defaultWidth
}

/** Top-level cards sitting directly on the board (not nested in a parent sidebar, not archived). */
export const rootCards = (b: Board) => b.cards.filter((c) => !c.parentId && !c.archived)

/** Visible child cards attached to `parentId`, oldest first. */
const tabRank = (c: Card) => c.tabOrder ?? c.createdAt
export const childrenOf = (b: Board, parentId: string) =>
  b.cards.filter((c) => c.parentId === parentId && !c.archived).sort((x, y) => tabRank(x) - tabRank(y) || x.createdAt - y.createdAt)

/** Every card nested under `parentId`, at any depth (independent of creation order, cycle-safe). */
export function descendantsOf(b: Board, parentId: string): Card[] {
  const out: Card[] = []
  const ids = new Set([parentId])
  const sorted = [...b.cards].sort((x, y) => x.createdAt - y.createdAt)
  let added = true
  while (added) {
    added = false
    for (const c of sorted) {
      if (c.parentId && ids.has(c.parentId) && !ids.has(c.id)) {
        out.push(c)
        ids.add(c.id)
        added = true
      }
    }
  }
  return out
}

/** Ancestors of a card, nearest first. */
export function ancestorsOf(b: Board, c: Card): Card[] {
  const out: Card[] = []
  const seen = new Set<string>([c.id])
  let cur = c
  while (cur.parentId && !seen.has(cur.parentId)) {
    const parent = cardOf(b, cur.parentId)
    if (!parent) break
    out.push(parent)
    seen.add(parent.id)
    cur = parent
  }
  return out
}

/** Walk up parentId chain to find the top-level root card on the board. */
export function rootOfCard(b: Board, c: Card): Card {
  const seen = new Set<string>()
  let cur = c
  while (cur.parentId && !seen.has(cur.id)) {
    seen.add(cur.id)
    const parent = cardOf(b, cur.parentId)
    if (!parent) break
    cur = parent
  }
  return cur
}

/** Archived cards (most recently created first). */
export const archivedCards = (b: Board) => b.cards.filter((c) => c.archived).sort((x, y) => y.createdAt - x.createdAt)

/** All thread cards on the board (not archived). */
export const threadCards = (b: Board) => b.cards.filter((c) => c.kind === 'thread' && !c.archived)

/** Forks created directly from a thread (whether still nested in its sidebar or promoted). */
export const forksOfThread = (b: Board, threadId: string) =>
  b.cards
    .filter((c) => c.kind === 'thread' && !c.archived && threadPropsOf(c).forkOf?.threadId === threadId)
    .sort((x, y) => x.createdAt - y.createdAt)

export const isRunning = (c: Card | undefined): boolean => {
  if (!c || c.kind !== 'thread') return false
  return threadPropsOf(c).messages.some((m) => m.status === 'running')
}

export const hasRunningDescendant = (b: Board, cardId: string): boolean =>
  descendantsOf(b, cardId).some((c) => !c.archived && isRunning(c))

/** Convert a child fork's quote onto its first message when promoted if needed. */
export function promoteCardRecord(c: Card, at?: { x: number; y: number }): Card {
  const { parentId: _dropParent, tabOrder: _dropTab, ...rest } = c
  const nextX = Math.round(at?.x ?? c.x)
  const nextY = Math.round(at?.y ?? c.y)
  if (c.kind === 'thread') {
    const tp = threadPropsOf(c)
    if (tp.forkOf) {
      const passage = (tp.forkOf.plainText ? tp.forkOf.quote : htmlToPlainText(markdownToHtml(tp.forkOf.quote))).replace(/\s+/g, ' ').trim()
      const first = tp.messages.findIndex((m) => m.role === 'user')
      const messages =
        first >= 0 && !tp.messages[first].quote && passage
          ? tp.messages.map((m, i) => (i === first ? { ...m, quote: passage } : m))
          : tp.messages
      return {
        ...rest,
        x: nextX,
        y: nextY,
        cardW: c.cardW ?? NODE_FORK_W,
        props: { ...tp, messages } as unknown as Record<string, unknown>,
      }
    }
  }
  return { ...rest, x: nextX, y: nextY }
}

/** Width of a top-level card with its open side panels (the chain of open subcards to its right). */
export function cardSpanWidth(b: Board, c: Card): number {
  let w = cardNodeWidth(c)
  const seen = new Set([c.id])
  let cur = c
  while (cur.activeChildId && !seen.has(cur.activeChildId)) {
    const kid = cardOf(b, cur.activeChildId)
    if (!kid || kid.archived || kid.parentId !== cur.id) break
    w += cardNodeWidth(kid, true)
    seen.add(kid.id)
    cur = kid
  }
  return w
}

/** Find a non-overlapping top-left position near (x, y) so new cards don't bury existing ones. */
export function freeSpotNear(b: Board, x: number, y: number, w = NODE_THREAD_W): { x: number; y: number } {
  const occupied = rootCards(b).map((c) => ({
    x: c.x,
    y: c.y,
    w: cardSpanWidth(b, c),
    h: c.cardH ?? FRAME_H,
  }))
  const overlaps = (cx: number, cy: number) =>
    occupied.some(
      (f) => cx < f.x + f.w + ROW_GAP / 2 && cx + w + ROW_GAP / 2 > f.x && cy < f.y + f.h + ROW_GAP / 2 && cy + FRAME_H + ROW_GAP / 2 > f.y,
    )
  const cx = Math.round(x)
  const cy = Math.round(y)
  if (!overlaps(cx, cy)) return { x: cx, y: cy }
  const stepX = Math.max(w, NODE_DOC_W) + ROW_GAP
  const stepY = FRAME_H + ROW_GAP
  for (let ring = 1; ring <= 8; ring++) {
    const candidates = [
      { x: cx + ring * stepX, y: cy },
      { x: cx, y: cy + ring * stepY },
      { x: cx - ring * stepX, y: cy },
      { x: cx, y: cy - ring * stepY },
      { x: cx + ring * stepX, y: cy + ring * stepY },
      { x: cx - ring * stepX, y: cy + ring * stepY },
    ]
    for (const c of candidates) {
      if (!overlaps(c.x, c.y)) return c
    }
  }
  return { x: cx + stepX, y: cy }
}

/**
 * A free spot for a new top-level card `w` wide and about `h` tall, right beside `nearId`'s top-level card (and its open
 * panels): level with it, else lower down that same column under whatever is in the way, so cards an agent or a link
 * opens line up next to where they came from instead of jumping across the board.
 */
export function spotBeside(b: Board, nearId: string | undefined, w: number, h = FRAME_H): { x: number; y: number } {
  const near = cardOf(b, nearId)
  if (!near) return freeSpotNear(b, 120, 120, w)
  const root = rootOfCard(b, near)
  const x = Math.round(root.x + cardSpanWidth(b, root) + ROW_GAP)
  const others = rootCards(b).map((c) => ({ x: c.x, y: c.y, w: cardSpanWidth(b, c), h: c.cardH ?? FRAME_H }))
  const pad = ROW_GAP / 2
  let y = Math.round(root.y)
  for (let i = 0; i < 50; i++) {
    const hit = others.find((f) => x < f.x + f.w + pad && x + w + pad > f.x && y < f.y + f.h + pad && y + h + pad > f.y)
    if (!hit) return { x, y }
    y = Math.round(hit.y + hit.h + ROW_GAP)
  }
  return freeSpotNear(b, x, root.y, w)
}

