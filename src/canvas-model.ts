// Data model, inline hyperlink/Q&A markup helpers (HTML + legacy Markdown),
// archiving, per-card prompt history, and derived relationship tagging for the free canvas.
import {
  decodeHtmlEntities,
  ensureHtmlBody,
  escapeHtml,
  formatHtmlCanvasLink,
  htmlToPlainText,
  isHtmlBody,
} from './html-codec.ts'

export type ElementKind = 'note' | 'chart' | 'concept'

export type CardPromptEntry = {
  id: string
  prompt: string
  summary: string
  createdCards?: Array<{ id: string; title: string }>
  updatedCards?: Array<{ id: string; title: string }>
  linkedCount?: number
  previousBody?: string
  /** 'question' entries carry the AI's answer instead of changing the card. */
  intent?: PromptIntent
  answer?: string
  status: 'pending' | 'done' | 'error'
  error?: string
  at: number
}

export type PromptIntent = 'question' | 'edit'

const POLITE_LEAD = /^(?:(?:hey|ok(?:ay)?|so|now|then|also|and|please|pls|kindly)[,\s]+|(?:can|could|would|will) you(?: please)?\s+|(?:can|could) (?:i|we)\s+|i (?:want|need|would like) (?:you )?to\s+|let'?s\s+|go ahead and\s+)+/
const EDIT_LEAD =
  /^(?:add|append|insert|include|put|create|make|build|generate|write|draft|rewrite|reword|rephrase|update|change|edit|modify|replace|rename|retitle|remove|delete|drop|strip|fix|correct|convert|turn|transform|expand|extend|elaborate|flesh|develop|shorten|condense|trim|simplify|reformat|restructure|reorgani[sz]e|organi[sz]e|sort|group|merge|combine|split|move|link|tag|connect|wire|fill|populate|list|tabulate|translate|improve|polish|clean|highlight|give|attach|embed|collapse|swap|undo|revert|summari[sz]e (?:it |this )?(?:into|as|in)|what if|how about)\b/
const QUESTION_LEAD =
  /^(?:what|what's|whats|why|how|how's|who|whom|whose|when|where|which|is|are|am|was|were|does|do|did|has|have|had|should|shall|could|would|will|can|may|might|must|explain|describe|clarify|define|compare|tell me|help me understand|walk me through|show me (?:how|why|where|what|which)|i wonder|wondering|any idea|eli5|summari[sz]e)\b/

/**
 * Decide whether a free-form prompt is asking for an answer or for the board to change.
 * Any clause that reads as an edit command wins (e.g. "Why is this wrong? Fix it."); otherwise a
 * leading question word or a trailing "?" makes it a question. Ambiguous prompts default to edit.
 */
export function classifyPromptIntent(prompt: string): PromptIntent {
  const text = prompt.trim().toLowerCase().replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
  if (!text) return 'edit'
  const clauses = text
    .split(/(?:[.!?;\n]+|,?\s+(?:and then|and also|then|and)\s+)/)
    .map((c) => c.trim().replace(POLITE_LEAD, '').trim())
    .filter(Boolean)
  if (clauses.some((c) => EDIT_LEAD.test(c))) return 'edit'
  if (clauses.length && QUESTION_LEAD.test(clauses[0])) return 'question'
  if (text.endsWith('?')) return 'question'
  return 'edit'
}

/** Rough rendered height of a card before it is on screen, used to place new cards without overlap. */
export function estimateCardHeight(body: string, width = 360): number {
  const html = body || ''
  const text = htmlToPlainText(html.replace(/<div[^>]*data-type="[^"]*"[^>]*>[\s\S]*?<\/div>/gi, ' '))
  const charsPerLine = Math.max(24, Math.round((width - 32) / 7.2))
  const blocks = (html.match(/<(?:p|li|h[1-6]|blockquote|pre)\b/gi) ?? []).length
  let h = 64 + Math.ceil(text.length / charsPerLine) * 21 + blocks * 8
  h += (html.match(/<tr\b/gi) ?? []).length * 34
  const imgs = (html.match(/<img\b/gi) ?? []).length
  // Unknown aspect ratio: assume portrait (screens, mockups) so estimates err toward extra space.
  h += imgs * Math.round((width - 32) * 1.5)
  h += (html.match(/data-type="(?:canvas-viz|canvas-video)"/gi) ?? []).length * 230
  for (const m of html.matchAll(/data-type="live-widget"[^>]*?data-height="(\d+)"/gi)) h += Number(m[1]) + 40
  return Math.min(1400, Math.max(140, h))
}

/** True when a card has no meaningful content worth archiving (no text, table, media or widget). */
export function isEmptyElement(el: Pick<CanvasElement, 'body'>): boolean {
  const body = el.body || ''
  if (/<(?:img|video|iframe|table|hr)\b|data-type="(?:live-widget|canvas-video|canvas-viz)"/i.test(body)) return false
  return !htmlToPlainText(body).trim()
}

export type CanvasElement = {
  id: string
  title: string
  body: string
  x: number
  y: number
  width: number
  height?: number
  z?: number
  kind?: ElementKind
  archived?: boolean
  archivedAt?: number
  promptHistory?: CardPromptEntry[]
  updatedAt: number
}

export type QuestionMessage = {
  role: 'user' | 'assistant'
  text: string
  at: number
}

export type QuestionThread = {
  id: string
  elementId: string
  selectedText: string
  messages: QuestionMessage[]
  status: 'pending' | 'answered' | 'error'
  error?: string
  createdAt: number
  updatedAt: number
}

export type ViewportState = {
  x: number
  y: number
  scale: number
}

export type ProjectColor = 'indigo' | 'orange' | 'teal' | 'rose' | 'emerald' | 'sky'

export const PROJECT_COLORS: ProjectColor[] = ['indigo', 'orange', 'teal', 'rose', 'emerald', 'sky']

export type CanvasProject = {
  id: string
  name: string
  color?: ProjectColor
  codebasePath?: string
  collapsed?: boolean
  createdAt: number
  updatedAt: number
}

export type Board = {
  version: 1
  id: string
  projectId?: string
  name: string
  codebasePath?: string
  viewport?: ViewportState
  elements: CanvasElement[]
  questions: Record<string, QuestionThread>
  createdAt: number
  updatedAt: number
}

export type BoardSummary = {
  id: string
  projectId?: string
  name: string
  updatedAt: number
  elementCount: number
  codebasePath?: string
  /** Folder holding the board on disk (set by the store). */
  dir?: string
}

export function formatRelativeAge(ts: number, now = Date.now()): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000))
  if (diffSec < 60) return 'now'
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d`
  const months = Math.floor(days / 30)
  return `${months}mo`
}

export type ParsedCanvasLink = {
  kind: 'element' | 'question' | 'both'
  targetId?: string
  relationship?: string
  qaIds: string[]
}

export type InlineLinkSpan = {
  index: number
  start: number
  end: number
  raw: string
  label: string
  innerHtml?: string
  format: 'html' | 'markdown'
  href: string
  title?: string
  parsed: ParsedCanvasLink
}

export type IncomingRelation = {
  fromId: string
  fromTitle: string
  relationship?: string
  label: string
}

export type OutgoingRelation = {
  toId: string
  toTitle: string
  relationship?: string
  label: string
}

export type ElementGraphInfo = {
  outgoing: OutgoingRelation[]
  incoming: IncomingRelation[]
  /** Synthesized semantic tags such as "Toddler Event" derived from incoming part-of + is-a links. */
  derivedTags: string[]
  /** Individual normalized tag tokens for filtering/search. */
  tagTokens: string[]
}

export const DEFAULT_RELATIONSHIPS = [
  'part of',
  'is a',
  'leads to',
  'uses',
  'blocks',
  'unlocks',
  'introduces',
  'related to',
]

export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'element'
  )
}

export function uniqueElementId(title: string, existing: Iterable<string>): string {
  const used = new Set(existing)
  const base = slugify(title)
  if (!used.has(base)) return base
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`
    if (!used.has(candidate)) return candidate
  }
}

export function parseCanvasHref(href: string, title?: string | null): ParsedCanvasLink | undefined {
  const clean = (href || '').trim()
  if (clean.startsWith('el:')) {
    const rest = clean.slice(3)
    const qIdx = rest.indexOf('?')
    const rawTarget = qIdx >= 0 ? rest.slice(0, qIdx) : rest
    const query = qIdx >= 0 ? rest.slice(qIdx + 1) : ''
    let targetId = rawTarget
    try {
      targetId = decodeURIComponent(rawTarget)
    } catch {
      /* keep raw */
    }
    if (!targetId) return undefined
    const params = new URLSearchParams(query)
    const qaParam = params.get('qa') || ''
    const qaIds = qaParam
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const rel = (title?.trim() || params.get('rel')?.trim() || '') || undefined
    return {
      kind: qaIds.length ? 'both' : 'element',
      targetId,
      relationship: rel,
      qaIds,
    }
  }
  if (clean.startsWith('qa:')) {
    const raw = clean.slice(3)
    const qaIds = raw
      .split(',')
      .map((s) => {
        try {
          return decodeURIComponent(s.trim())
        } catch {
          return s.trim()
        }
      })
      .filter(Boolean)
    if (!qaIds.length) return undefined
    return { kind: 'question', qaIds }
  }
  return undefined
}

export function buildCanvasHref(opts: { targetId?: string; qaIds?: string[] }): string {
  const qaIds = [...new Set((opts.qaIds ?? []).filter(Boolean))]
  if (opts.targetId) {
    const base = `el:${encodeURIComponent(opts.targetId)}`
    return qaIds.length ? `${base}?qa=${qaIds.map(encodeURIComponent).join(',')}` : base
  }
  if (qaIds.length) return `qa:${qaIds.map(encodeURIComponent).join(',')}`
  return ''
}

export function formatCanvasLink(
  label: string,
  opts: { targetId?: string; relationship?: string; qaIds?: string[] },
): string {
  const href = buildCanvasHref(opts)
  if (!href) return label
  const safeLabel = label.replace(/\r?\n/g, ' ').replace(/\]/g, '\\]')
  const rel = opts.relationship?.trim()
  if (rel && opts.targetId) {
    const safeRel = rel.replace(/"/g, "'")
    return `[${safeLabel}](${href} "${safeRel}")`
  }
  return `[${safeLabel}](${href})`
}

function readAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const m = re.exec(attrs)
  if (!m) return undefined
  return decodeHtmlEntities(m[1] ?? m[2] ?? '')
}

function stripTagsToPlain(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ''))
}

/** Regions of body that are non-linkable fenced code blocks (keeps timeline/flow blocks linkable). */
function ignoredCodeRanges(body: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  const lines = body.split('\n')
  let offset = 0
  let inCode = false
  let ignoreBlock = false
  let blockStart = 0
  for (const line of lines) {
    const fence = /^\s*```([\w-]*)/.exec(line)
    if (fence) {
      if (!inCode) {
        inCode = true
        const lang = (fence[1] || '').toLowerCase()
        ignoreBlock = lang !== 'timeline' && lang !== 'flow'
        blockStart = offset
      } else {
        if (ignoreBlock) ranges.push([blockStart, offset + line.length])
        inCode = false
        ignoreBlock = false
      }
    }
    offset += line.length + 1
  }
  if (inCode && ignoreBlock) ranges.push([blockStart, body.length])
  return ranges
}

function insideRanges(pos: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([s, e]) => pos >= s && pos < e)
}

function findHtmlInlineLinks(body: string): InlineLinkSpan[] {
  const spans: InlineLinkSpan[] = []
  // Skip live-widget / pre code regions when finding anchors.
  const skipRanges: Array<[number, number]> = []
  const skipRe = /<(?:pre\b[^>]*>[\s\S]*?<\/pre>|div\b[^>]*data-type="(?:live-widget|canvas-viz)"[^>]*>[\s\S]*?<\/div>)/gi
  let sm: RegExpExecArray | null
  while ((sm = skipRe.exec(body)) !== null) {
    skipRanges.push([sm.index, sm.index + sm[0].length])
  }

  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
  let match: RegExpExecArray | null
  let index = 0
  while ((match = anchorRe.exec(body)) !== null) {
    if (insideRanges(match.index, skipRanges)) continue
    const attrs = match[1] || ''
    const innerHtml = match[2] || ''
    const href = readAttr(attrs, 'href') || ''
    const dataTarget = readAttr(attrs, 'data-target-id')?.trim() || undefined
    const dataRel = readAttr(attrs, 'data-rel')?.trim() || undefined
    const dataQa = (readAttr(attrs, 'data-qa') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const titleAttr = readAttr(attrs, 'title')

    let parsed = parseCanvasHref(href, dataRel || titleAttr)
    if (!parsed && (dataTarget || dataQa.length)) {
      parsed = {
        kind: dataTarget && dataQa.length ? 'both' : dataTarget ? 'element' : 'question',
        targetId: dataTarget,
        relationship: dataTarget ? dataRel : undefined,
        qaIds: dataQa,
      }
    } else if (parsed) {
      // Merge explicit data attributes if present (TipTap may serialize attrs alongside href).
      const targetId = dataTarget ?? parsed.targetId
      const qaIds = [...new Set([...(parsed.qaIds ?? []), ...dataQa])]
      const relationship = targetId ? dataRel ?? parsed.relationship : undefined
      parsed = {
        kind: targetId && qaIds.length ? 'both' : targetId ? 'element' : 'question',
        targetId,
        relationship,
        qaIds,
      }
    }
    if (!parsed) continue

    const canonicalHref = buildCanvasHref({ targetId: parsed.targetId, qaIds: parsed.qaIds })
    spans.push({
      index: index++,
      start: match.index,
      end: match.index + match[0].length,
      raw: match[0],
      label: stripTagsToPlain(innerHtml),
      innerHtml,
      format: 'html',
      href: canonicalHref || href,
      title: parsed.relationship,
      parsed,
    })
  }
  return spans
}

/** Finds all inline canvas links (`el:` / `qa:`) with exact character offsets in `body` (supports HTML and Markdown). */
export function findInlineLinks(body: string): InlineLinkSpan[] {
  if (!body) return []
  if (isHtmlBody(body) || /<a\b[^>]*(?:data-canvas-link|data-target-id|data-qa|href="(?:el|qa):)/i.test(body)) {
    return findHtmlInlineLinks(body)
  }

  const ignored = ignoredCodeRanges(body)
  const spans: InlineLinkSpan[] = []
  const re = /(?<!!)\[((?:\\.|[^\]\n])+)\]\(((?:el|qa):[^\s)]+)(?:\s+"([^"\n]*)")?\)/g
  let match: RegExpExecArray | null
  let index = 0
  while ((match = re.exec(body)) !== null) {
    if (insideRanges(match.index, ignored)) continue
    const label = match[1].replace(/\\([[\]])/g, '$1')
    const href = match[2]
    const title = match[3]
    const parsed = parseCanvasHref(href, title)
    if (!parsed) continue
    spans.push({
      index: index++,
      start: match.index,
      end: match.index + match[0].length,
      raw: match[0],
      label,
      format: 'markdown',
      href,
      title,
      parsed,
    })
  }
  return spans
}

/** Simplifies a container/scope title like "Toddler Stage" or "Toddler Chart" to "Toddler" for composite tags. */
function shortScopeName(title: string): string {
  const stripped = title
    .trim()
    .replace(/\s+(stage|chart|table|board|timeline|map|list|overview|notes?)$/i, '')
    .trim()
  return stripped || title.trim()
}

/** Singularizes simple plural category titles like "Events" -> "Event" for composite tags. */
function singularTypeName(title: string): string {
  const clean = title.trim()
  if (/ies$/i.test(clean) && clean.length > 4) return clean.slice(0, -3) + 'y'
  if (/[^s]s$/i.test(clean) && clean.length > 3 && !/(ss|us|is)$/i.test(clean)) return clean.slice(0, -1)
  return clean
}

const PART_OF_RE = /^(part\s+of|in|belongs\s+to|within|inside|member\s+of|stage\s+of)$/i
const IS_A_RE = /^(is\s+a|is\s+an|type|kind\s+of|category|instance\s+of)$/i

/** Computes outgoing links, incoming relationships, and derived semantic tags for active (non-archived) elements. */
export function computeBoardGraph(elements: CanvasElement[]): Map<string, ElementGraphInfo> {
  const activeElements = elements.filter((e) => !e.archived)
  const byId = new Map(activeElements.map((e) => [e.id, e]))
  const outgoingMap = new Map<string, OutgoingRelation[]>()
  const incomingMap = new Map<string, IncomingRelation[]>()
  for (const el of elements) {
    outgoingMap.set(el.id, [])
    incomingMap.set(el.id, [])
  }

  for (const el of activeElements) {
    const links = findInlineLinks(el.body)
    const seenOut = new Set<string>()
    for (const link of links) {
      const targetId = link.parsed.targetId
      if (!targetId) continue
      const target = byId.get(targetId)
      if (!target) continue
      const rel = link.parsed.relationship?.trim() || undefined
      const key = `${targetId}::${(rel || '').toLowerCase()}`
      if (!seenOut.has(key)) {
        seenOut.add(key)
        outgoingMap.get(el.id)!.push({
          toId: targetId,
          toTitle: target.title,
          relationship: rel,
          label: link.label,
        })
      }
      const inc = incomingMap.get(targetId)!
      const incKey = `${el.id}::${(rel || '').toLowerCase()}`
      if (!inc.some((x) => `${x.fromId}::${(x.relationship || '').toLowerCase()}` === incKey)) {
        inc.push({
          fromId: el.id,
          fromTitle: el.title,
          relationship: rel,
          label: link.label,
        })
      }
    }
  }

  const result = new Map<string, ElementGraphInfo>()
  for (const el of elements) {
    const outgoing = outgoingMap.get(el.id) ?? []
    const incoming = incomingMap.get(el.id) ?? []
    const partOfParents: string[] = []
    const isATypes: string[] = []
    const tagTokens = new Set<string>()

    for (const rel of incoming) {
      if (!rel.relationship) continue
      if (PART_OF_RE.test(rel.relationship)) {
        const scope = shortScopeName(rel.fromTitle)
        if (!partOfParents.includes(scope)) partOfParents.push(scope)
        tagTokens.add(scope)
        tagTokens.add(rel.fromTitle)
      } else if (IS_A_RE.test(rel.relationship)) {
        const kind = singularTypeName(rel.fromTitle)
        if (!isATypes.includes(kind)) isATypes.push(kind)
        tagTokens.add(kind)
      }
    }

    const derivedTags: string[] = []
    if (partOfParents.length && isATypes.length) {
      for (const scope of partOfParents) {
        for (const kind of isATypes) {
          const combined = scope.toLowerCase().endsWith(kind.toLowerCase()) ? scope : `${scope} ${kind}`
          if (!derivedTags.includes(combined)) derivedTags.push(combined)
          tagTokens.add(combined)
        }
      }
    } else if (isATypes.length) {
      for (const kind of isATypes) {
        if (!derivedTags.includes(kind)) derivedTags.push(kind)
      }
    } else if (partOfParents.length) {
      for (const scope of partOfParents) {
        if (!derivedTags.includes(scope)) derivedTags.push(scope)
      }
    }

    result.set(el.id, {
      outgoing,
      incoming,
      derivedTags,
      tagTokens: [...tagTokens],
    })
  }
  return result
}

export type RelatedHighlight = {
  relationship: string
  /** 'out': the selected card links to this card; 'in': this card links to the selected card. */
  direction: 'out' | 'in'
  color: string
}

const RELATIONSHIP_COLOR_MAP: Record<string, string> = {
  'part of': '#4fd1a5',
  'is a': '#f5b74e',
  'leads to': '#f08a7e',
  uses: '#7cc4ff',
  blocks: '#ff6b81',
  unlocks: '#b4e06b',
  introduces: '#e59af0',
  'related to': '#9aa7c7',
}
const EXTRA_RELATIONSHIP_COLORS = ['#ffd166', '#5eead4', '#fb923c', '#a5b4fc', '#f9a8d4', '#86efac', '#fca5a5', '#67e8f9']

/** Stable color per relationship name: known relationships have fixed colors, others hash into a palette. */
export function relationshipColor(relationship?: string): string {
  const key = (relationship || '').trim().toLowerCase()
  if (!key) return '#8b93a7'
  if (RELATIONSHIP_COLOR_MAP[key]) return RELATIONSHIP_COLOR_MAP[key]
  let h = 0
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return EXTRA_RELATIONSHIP_COLORS[h % EXTRA_RELATIONSHIP_COLORS.length]
}

/** Cards connected to the selected card, each with the relationship(s) and color that connect them. */
export function relatedHighlights(
  graph: Map<string, ElementGraphInfo>,
  selectedId?: string,
): Map<string, RelatedHighlight[]> {
  const out = new Map<string, RelatedHighlight[]>()
  const info = selectedId ? graph.get(selectedId) : undefined
  if (!info || !selectedId) return out
  const add = (id: string, relationship: string | undefined, direction: 'out' | 'in') => {
    if (id === selectedId) return
    const rel = relationship?.trim() || 'linked'
    const list = out.get(id) ?? []
    if (!list.some((r) => r.direction === direction && r.relationship.toLowerCase() === rel.toLowerCase())) {
      list.push({ relationship: rel, direction, color: relationshipColor(relationship) })
    }
    out.set(id, list)
  }
  for (const r of info.outgoing) add(r.toId, r.relationship, 'out')
  for (const r of info.incoming) add(r.fromId, r.relationship, 'in')
  return out
}

export function collectBoardRelationships(elements: CanvasElement[]): string[] {
  const seen = new Map<string, string>()
  for (const r of DEFAULT_RELATIONSHIPS) seen.set(r.toLowerCase(), r)
  for (const el of elements) {
    if (el.archived) continue
    for (const link of findInlineLinks(el.body)) {
      const rel = link.parsed.relationship?.trim()
      if (rel && !seen.has(rel.toLowerCase())) seen.set(rel.toLowerCase(), rel)
    }
  }
  return [...seen.values()]
}

// ─── Selection mapping & inline link/question mutations ─────────────────────

export type SelectionTarget =
  | { mode: 'range'; start: number; end: number; text: string }
  | { mode: 'anchor'; anchorIndex: number; text: string }
  | { mode: 'rendered'; text: string; prefix: string; suffix: string }

function normalizeForMatch(s: string): string {
  return decodeHtmlEntities(s)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\[([^\]]+)\]\((?:el|qa|https?|file|repo):[^)]+\)/g, '$1')
    .replace(/[*_`~#>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function commonSuffixLength(a: string, b: string): number {
  let n = 0
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++
  return n
}

function commonPrefixLength(a: string, b: string): number {
  let n = 0
  while (n < a.length && n < b.length && a[n] === b[n]) n++
  return n
}

function buildFlexiblePattern(text: string): RegExp {
  const parts = text.trim().split(/\s+/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(parts.join('[\\s*_`~]+'), 'g')
}

/** Finds character range [start, end] in an HTML body for a rendered text selection, staying outside tags/existing anchors. */
function locateHtmlRenderedSelection(
  html: string,
  text: string,
  prefix: string,
  suffix: string,
): { start: number; end: number } | undefined {
  const clean = text.trim()
  if (!clean) return undefined

  // Exclude <pre>, <a ...>...</a>, and widget/viz blocks from plain text matching.
  const excluded: Array<[number, number]> = []
  const exclRe = /<(?:pre\b[^>]*>[\s\S]*?<\/pre>|a\b[^>]*>[\s\S]*?<\/a>|div\b[^>]*data-type="(?:live-widget|canvas-viz)"[^>]*>[\s\S]*?<\/div>)/gi
  let em: RegExpExecArray | null
  while ((em = exclRe.exec(html)) !== null) {
    excluded.push([em.index, em.index + em[0].length])
  }

  // Collect text segments outside HTML tags.
  const textRuns: Array<{ rawStart: number; rawEnd: number; decoded: string }> = []
  const tagRe = /<[^>]+>/g
  let last = 0
  let tm: RegExpExecArray | null
  const pushRun = (s: number, e: number) => {
    if (e <= s) return
    if (insideRanges(s, excluded)) return
    textRuns.push({ rawStart: s, rawEnd: e, decoded: decodeHtmlEntities(html.slice(s, e)) })
  }
  while ((tm = tagRe.exec(html)) !== null) {
    pushRun(last, tm.index)
    last = tm.index + tm[0].length
  }
  pushRun(last, html.length)

  const normPrefix = normalizeForMatch(prefix)
  const normSuffix = normalizeForMatch(suffix)
  const candidates: Array<{ start: number; end: number; score: number }> = []

  // First try exact/entity-encoded match within a single text node (the common case in HTML & tables).
  const rawNeedles = [...new Set([clean, escapeHtml(clean)])]
  for (const run of textRuns) {
    const rawSlice = html.slice(run.rawStart, run.rawEnd)
    for (const needle of rawNeedles) {
      let from = 0
      while (from < rawSlice.length) {
        const hit = rawSlice.indexOf(needle, from)
        if (hit < 0) break
        const start = run.rawStart + hit
        const end = start + needle.length
        const before = normalizeForMatch(html.slice(Math.max(0, start - 140), start))
        const after = normalizeForMatch(html.slice(end, Math.min(html.length, end + 140)))
        const score = commonSuffixLength(before, normPrefix) + commonPrefixLength(after, normSuffix)
        candidates.push({ start, end, score })
        from = hit + needle.length
      }
    }
  }

  // Fallback: match across inline formatting tags like <strong>foo</strong> bar.
  if (!candidates.length) {
    const words = clean.split(/\s+/).map((w) => escapeHtml(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    const acrossTags = new RegExp(words.join('(?:\\s|<\\/?(?:strong|em|b|i|code|s|span)[^>]*>)+'), 'g')
    let am: RegExpExecArray | null
    while ((am = acrossTags.exec(html)) !== null) {
      const start = am.index
      const end = start + am[0].length
      if (insideRanges(start, excluded)) continue
      const before = normalizeForMatch(html.slice(Math.max(0, start - 140), start))
      const after = normalizeForMatch(html.slice(end, Math.min(html.length, end + 140)))
      const score = commonSuffixLength(before, normPrefix) + commonPrefixLength(after, normSuffix)
      candidates.push({ start, end, score })
    }
  }

  if (!candidates.length) return undefined
  candidates.sort((a, b) => b.score - a.score || a.start - b.start)
  return { start: candidates[0].start, end: candidates[0].end }
}

/** Finds character range [start, end] in Markdown `body` for a rendered selection, avoiding link URLs and code blocks. */
function locateRenderedSelection(body: string, text: string, prefix: string, suffix: string): { start: number; end: number } | undefined {
  if (isHtmlBody(body)) return locateHtmlRenderedSelection(body, text, prefix, suffix)

  const clean = text.trim()
  if (!clean) return undefined
  const ignored = ignoredCodeRanges(body)
  const existingLinks = findInlineLinks(body)
  const urlRanges: Array<[number, number]> = []
  const mdLinkRe = /\[(?:\\.|[^\]\n])+\](\([^)\n]+\))/g
  let m: RegExpExecArray | null
  while ((m = mdLinkRe.exec(body)) !== null) {
    const urlStart = m.index + m[0].length - m[1].length
    urlRanges.push([urlStart, m.index + m[0].length])
  }

  const candidates: Array<{ start: number; end: number; score: number }> = []
  const normPrefix = normalizeForMatch(prefix)
  const normSuffix = normalizeForMatch(suffix)

  const addMatches = (re: RegExp) => {
    let match: RegExpExecArray | null
    while ((match = re.exec(body)) !== null) {
      const start = match.index
      const end = start + match[0].length
      if (insideRanges(start, ignored) || insideRanges(start, urlRanges)) continue
      const enclosing = existingLinks.find((l) => start >= l.start && end <= l.end)
      if (enclosing && match[0].trim() !== enclosing.label.trim()) continue
      const before = normalizeForMatch(body.slice(Math.max(0, start - 90), start))
      const after = normalizeForMatch(body.slice(end, Math.min(body.length, end + 90)))
      const score = commonSuffixLength(before, normPrefix) + commonPrefixLength(after, normSuffix)
      candidates.push({ start, end, score })
    }
  }

  const exactRe = new RegExp(clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')
  addMatches(exactRe)
  if (!candidates.length) addMatches(buildFlexiblePattern(clean))
  if (!candidates.length) return undefined

  candidates.sort((a, b) => b.score - a.score || a.start - b.start)
  return { start: candidates[0].start, end: candidates[0].end }
}

export type LinkMutation = {
  targetId?: string
  relationship?: string
  addQaId?: string
  clearElementLink?: boolean
  removeQaId?: string
}

/**
 * Applies a link or Q&A highlight mutation to a selection in `body` (supports both HTML and Markdown).
 * If the selection is already an inline link/question anchor, merges or updates it in place.
 */
export function mutateSelectionLink(
  body: string,
  selection: SelectionTarget,
  mutation: LinkMutation,
): { body: string; matched: boolean; label: string } {
  const htmlMode = isHtmlBody(body)
  const links = findInlineLinks(body)

  const applyToAnchor = (anchor: InlineLinkSpan) => {
    const nextTarget = mutation.clearElementLink
      ? undefined
      : mutation.targetId !== undefined
        ? mutation.targetId
        : anchor.parsed.targetId
    const nextRel = mutation.clearElementLink
      ? undefined
      : mutation.relationship !== undefined
        ? mutation.relationship.trim() || undefined
        : anchor.parsed.relationship
    let nextQa = [...anchor.parsed.qaIds]
    if (mutation.addQaId && !nextQa.includes(mutation.addQaId)) nextQa.push(mutation.addQaId)
    if (mutation.removeQaId) nextQa = nextQa.filter((id) => id !== mutation.removeQaId)

    let replacement: string
    if (anchor.format === 'html') {
      const inner = anchor.innerHtml ?? escapeHtml(anchor.label)
      replacement =
        nextTarget || nextQa.length
          ? formatHtmlCanvasLink(inner, { targetId: nextTarget, relationship: nextRel, qaIds: nextQa })
          : inner
    } else {
      replacement =
        nextTarget || nextQa.length
          ? formatCanvasLink(anchor.label, { targetId: nextTarget, relationship: nextRel, qaIds: nextQa })
          : anchor.label
    }
    return {
      body: body.slice(0, anchor.start) + replacement + body.slice(anchor.end),
      matched: true,
      label: anchor.label,
    }
  }

  if (selection.mode === 'anchor') {
    const anchor = links.find((l) => l.index === selection.anchorIndex)
    if (!anchor) return { body, matched: false, label: selection.text }
    return applyToAnchor(anchor)
  }

  let range: { start: number; end: number } | undefined
  if (selection.mode === 'range') {
    if (selection.start >= 0 && selection.end > selection.start && selection.end <= body.length) {
      range = { start: selection.start, end: selection.end }
    }
  } else {
    range = locateRenderedSelection(body, selection.text, selection.prefix, selection.suffix)
  }

  if (!range) return { body, matched: false, label: selection.text }

  const enclosing = links.find((l) => range!.start >= l.start && range!.end <= l.end)
  if (enclosing) return applyToAnchor(enclosing)

  const rawSlice = body.slice(range.start, range.end)
  const lead = /^\s*/.exec(rawSlice)?.[0] ?? ''
  const trail = /\s*$/.exec(rawSlice)?.[0] ?? ''
  const inner = rawSlice.slice(lead.length, rawSlice.length - trail.length)
  if (!inner) return { body, matched: false, label: selection.text }

  const qaIds = mutation.addQaId ? [mutation.addQaId] : []
  const opts = {
    targetId: mutation.clearElementLink ? undefined : mutation.targetId,
    relationship: mutation.clearElementLink ? undefined : mutation.relationship,
    qaIds,
  }
  const replacement = htmlMode ? formatHtmlCanvasLink(inner, opts) : formatCanvasLink(inner, opts)
  return {
    body: body.slice(0, range.start) + lead + replacement + trail + body.slice(range.end),
    matched: true,
    label: htmlMode ? stripTagsToPlain(inner) : inner,
  }
}

/** Removes a specific Q&A id from all inline anchors in `body`, preserving any element links. */
export function removeQuestionFromBody(body: string, qaId: string): string {
  const links = findInlineLinks(body)
  let next = body
  for (let i = links.length - 1; i >= 0; i--) {
    const l = links[i]
    if (!l.parsed.qaIds.includes(qaId)) continue
    const remainingQa = l.parsed.qaIds.filter((id) => id !== qaId)
    let replacement: string
    if (l.format === 'html') {
      const inner = l.innerHtml ?? escapeHtml(l.label)
      replacement =
        l.parsed.targetId || remainingQa.length
          ? formatHtmlCanvasLink(inner, {
              targetId: l.parsed.targetId,
              relationship: l.parsed.relationship,
              qaIds: remainingQa,
            })
          : inner
    } else {
      replacement =
        l.parsed.targetId || remainingQa.length
          ? formatCanvasLink(l.label, {
              targetId: l.parsed.targetId,
              relationship: l.parsed.relationship,
              qaIds: remainingQa,
            })
          : l.label
    }
    next = next.slice(0, l.start) + replacement + next.slice(l.end)
  }
  return next
}

/** Unlinks any inline references to a permanently deleted element, preserving Q&A anchors if present. */
export function removeElementLinksFromBody(body: string, deletedId: string): string {
  const links = findInlineLinks(body)
  let next = body
  for (let i = links.length - 1; i >= 0; i--) {
    const l = links[i]
    if (l.parsed.targetId !== deletedId) continue
    let replacement: string
    if (l.format === 'html') {
      const inner = l.innerHtml ?? escapeHtml(l.label)
      replacement = l.parsed.qaIds.length ? formatHtmlCanvasLink(inner, { qaIds: l.parsed.qaIds }) : inner
    } else {
      replacement = l.parsed.qaIds.length ? formatCanvasLink(l.label, { qaIds: l.parsed.qaIds }) : l.label
    }
    next = next.slice(0, l.start) + replacement + next.slice(l.end)
  }
  return next
}

/** Upgrades any legacy Markdown element bodies in a board to directly-editable HTML on load. */
export function normalizeBoard(board: Board): Board {
  let changed = false
  const elements = (board.elements ?? []).map((el) => {
    if (!el.body || isHtmlBody(el.body)) return el
    changed = true
    return { ...el, body: ensureHtmlBody(el.body) }
  })
  return changed ? { ...board, elements } : board
}

export function createBlankBoard(name: string, id?: string, projectId?: string, codebasePath?: string): Board {
  const now = Date.now()
  return {
    version: 1,
    id: id || `${slugify(name)}-${now.toString(36).slice(-4)}`,
    projectId,
    name: name.trim() || 'Untitled Board',
    codebasePath,
    viewport: { x: 80, y: 60, scale: 1 },
    elements: [
      {
        id: 'welcome-note',
        title: name.trim() || 'Board Notes',
        kind: 'note',
        x: 100,
        y: 80,
        width: 440,
        z: 1,
        updatedAt: now,
        body: [
          '<p>Double-click anywhere on the canvas to place a new card, or select a card and use its bottom AI bar to build charts, tables, and live HTML widgets.</p>',
          '<ul>',
          '<li><p><strong>Double-click</strong> any text or table cell to edit directly in place.</p></li>',
          '<li><p>Highlight text and <strong>right-click</strong> to link, ask AI (purple Q&amp;A), or develop a new linked card.</p></li>',
          '</ul>',
        ].join('\n'),
      },
    ],
    questions: {},
    createdAt: now,
    updatedAt: now,
  }
}
