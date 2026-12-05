// Data model, inline hyperlink/Q&A markup helpers, and derived relationship tagging for the free canvas.

export type ElementKind = 'note' | 'chart' | 'concept'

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

/** Finds all inline canvas links (`el:` / `qa:`) with exact character offsets in `body`. */
export function findInlineLinks(body: string): InlineLinkSpan[] {
  const ignored = ignoredCodeRanges(body)
  const spans: InlineLinkSpan[] = []
  // Match standard markdown links: [label](href) or [label](href "title")
  // Excludes images preceded by '!'.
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

/** Computes outgoing links, incoming relationships, and derived semantic tags for every element on a board. */
export function computeBoardGraph(elements: CanvasElement[]): Map<string, ElementGraphInfo> {
  const byId = new Map(elements.map((e) => [e.id, e]))
  const outgoingMap = new Map<string, OutgoingRelation[]>()
  const incomingMap = new Map<string, IncomingRelation[]>()
  for (const el of elements) {
    outgoingMap.set(el.id, [])
    incomingMap.set(el.id, [])
  }

  for (const el of elements) {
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

export function collectBoardRelationships(elements: CanvasElement[]): string[] {
  const seen = new Map<string, string>()
  for (const r of DEFAULT_RELATIONSHIPS) seen.set(r.toLowerCase(), r)
  for (const el of elements) {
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
  return s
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

/** Finds character range [start, end] in `body` for a rendered selection, avoiding link URLs and code blocks. */
function locateRenderedSelection(body: string, text: string, prefix: string, suffix: string): { start: number; end: number } | undefined {
  const clean = text.trim()
  if (!clean) return undefined
  const ignored = ignoredCodeRanges(body)
  const existingLinks = findInlineLinks(body)
  // Avoid matching inside the "(el:...)" URL portion of any markdown link.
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
      // Don't match partially inside an existing link label unless it spans the whole label.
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
 * Applies a link or Q&A highlight mutation to a selection in `body`.
 * If the selection is already an inline link/question anchor, merges or updates it in place!
 */
export function mutateSelectionLink(
  body: string,
  selection: SelectionTarget,
  mutation: LinkMutation,
): { body: string; matched: boolean; label: string } {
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
    const replacement = nextTarget || nextQa.length
      ? formatCanvasLink(anchor.label, { targetId: nextTarget, relationship: nextRel, qaIds: nextQa })
      : anchor.label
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

  // If the located range coincides with or sits inside an existing inline link, update it cleanly!
  const enclosing = links.find((l) => range!.start >= l.start && range!.end <= l.end)
  if (enclosing) return applyToAnchor(enclosing)

  const rawSlice = body.slice(range.start, range.end)
  const lead = /^\s*/.exec(rawSlice)?.[0] ?? ''
  const trail = /\s*$/.exec(rawSlice)?.[0] ?? ''
  const inner = rawSlice.slice(lead.length, rawSlice.length - trail.length)
  if (!inner) return { body, matched: false, label: selection.text }

  const qaIds = mutation.addQaId ? [mutation.addQaId] : []
  const replacement = formatCanvasLink(inner, {
    targetId: mutation.clearElementLink ? undefined : mutation.targetId,
    relationship: mutation.clearElementLink ? undefined : mutation.relationship,
    qaIds,
  })
  return {
    body: body.slice(0, range.start) + lead + replacement + trail + body.slice(range.end),
    matched: true,
    label: inner,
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
    const replacement = l.parsed.targetId || remainingQa.length
      ? formatCanvasLink(l.label, {
          targetId: l.parsed.targetId,
          relationship: l.parsed.relationship,
          qaIds: remainingQa,
        })
      : l.label
    next = next.slice(0, l.start) + replacement + next.slice(l.end)
  }
  return next
}

/** Unlinks any inline references to a deleted element across all elements, preserving Q&A anchors if present. */
export function removeElementLinksFromBody(body: string, deletedId: string): string {
  const links = findInlineLinks(body)
  let next = body
  for (let i = links.length - 1; i >= 0; i--) {
    const l = links[i]
    if (l.parsed.targetId !== deletedId) continue
    const replacement = l.parsed.qaIds.length
      ? formatCanvasLink(l.label, { qaIds: l.parsed.qaIds })
      : l.label
    next = next.slice(0, l.start) + replacement + next.slice(l.end)
  }
  return next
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
        width: 420,
        z: 1,
        updatedAt: now,
        body: [
          'Double-click anywhere on the canvas to place a new element, or click **Edit** to type Markdown, tables, and charts.',
          '',
          '- Highlight any phrase and **right-click** to link it to another element (with an optional relationship like `part of` or `is a`).',
          '- Highlight and **right-click** to **Ask AI** (creates a purple Q&A highlight) or **Edit with AI**.',
        ].join('\n'),
      },
    ],
    questions: {},
    createdAt: now,
    updatedAt: now,
  }
}
