// Pure operations on a board: unified cards (threads, docs, HTML elements, browsers, terminals,
// locked DevTools sidecards, media), attached subcards, forks, chat drag-out cards, and drawings.
import { defaultViewerFor, getCardCore } from './cards.ts'
import type { CardCreateSpec } from './cards.ts'
import type { Board, Card, DrawingShape, Message, MessageRef, ThreadProps, TraceItem, TurnUsage } from './model.ts'
import {
  cardKind,
  cardNodeWidth,
  cardOf,
  childrenOf,
  descendantsOf,
  FRAME_H,
  freeSpotNear,
  isThreadCard,
  migrateFileCard,
  newId,
  normalizeRef,
  promoteCardRecord,
  rootOfCard,
  ROW_GAP,
  spotBeside,
  threadPropsOf,
} from './model.ts'
import { escapeHtml, htmlToPlainText, markdownToHtml, toDocHtml } from './html.ts'
import { planImageDrop } from './images.ts'
import type { ResolvedImage } from './images.ts'
import { parseReply, titleFrom } from './parse.ts'
import { transcript } from './prompts.ts'

const NEW = 'New thread'

const touch = (b: Board, now: number): Board => ({ ...b, updatedAt: now })

export function patchCard(b: Board, id: string, fn: (c: Card) => Card, now = Date.now()): Board {
  let changed = false
  const cards = b.cards.map((c) => {
    if (c.id !== id) return c
    const next = fn(c)
    if (next !== c) changed = true
    return next
  })
  return changed ? touch({ ...b, cards }, now) : b
}

export function patchThreadProps(b: Board, id: string, fn: (tp: ThreadProps, card: Card) => ThreadProps, now = Date.now()): Board {
  return patchCard(
    b,
    id,
    (c) => {
      if (!isThreadCard(c)) return c
      const tp = threadPropsOf(c)
      const nextProps = fn(tp, c)
      if (nextProps === tp) return c
      return { ...c, props: nextProps as unknown as Record<string, unknown>, updatedAt: now }
    },
    now,
  )
}

function patchMessage(b: Board, threadId: string, messageId: string, patch: Partial<Message>, now = Date.now()): Board {
  return patchThreadProps(
    b,
    threadId,
    (tp) => {
      if (!tp.messages.some((m) => m.id === messageId)) return tp
      return {
        ...tp,
        messages: tp.messages.map((m) => (m.id === messageId ? { ...m, ...patch } : m)),
      }
    },
    now,
  )
}

/**
 * Add a card. `kind` may name a file viewer (doc, code, pdf, sheet, image, video…) or 'file': with a file (or a board
 * asset) the card is stored as a file card that opens with that viewer.
 */
export function addCard(b: Board, spec: CardCreateSpec, now = Date.now()): { board: Board; id: string } {
  if (spec.kind === 'file') {
    const name = typeof spec.props?.file === 'string' ? spec.props.file : spec.asset
    if (name) spec = { ...spec, kind: defaultViewerFor(name) }
  }
  const cardSpec = getCardCore(spec.kind)
  const id = spec.id ?? newId(cardSpec.idPrefix)
  const title = spec.title.trim() || (spec.kind === 'thread' ? NEW : cardSpec.label)
  const prepared = cardSpec.prepareCreate ? cardSpec.prepareCreate(spec, id, title) : {}
  const card: Card = {
    id,
    kind: spec.kind,
    title,
    body: spec.body ?? '',
    ...(spec.asset ? { asset: spec.asset } : {}),
    ...(spec.htmlFile ? { htmlFile: spec.htmlFile } : {}),
    ...(spec.props ? { props: spec.props } : {}),
    ...prepared,
    ...(spec.parentId ? { parentId: spec.parentId } : {}),
    ...(spec.lockedToParent ? { lockedToParent: true } : {}),
    x: Math.round(spec.x),
    y: Math.round(spec.y),
    createdAt: now,
    updatedAt: now,
  }
  let cards = [...b.cards, migrateFileCard(card)]
  if (spec.parentId) {
    cards = cards.map((c) =>
      c.id === spec.parentId ? { ...c, sidebarOpen: true, activeChildId: id, updatedAt: now } : c,
    )
  }
  return { board: touch({ ...b, cards }, now), id }
}

/** Show a file card with another viewer ("Open with…"); the file's default viewer clears the choice. */
export function setFileViewer(b: Board, id: string, viewer: string, now = Date.now()): Board {
  const c = cardOf(b, id)
  if (!c || c.kind !== 'file') return b
  const file = typeof c.props?.file === 'string' ? c.props.file : c.asset ?? ''
  const props = { ...(c.props ?? {}) }
  if (!file || defaultViewerFor(file) === viewer) delete props.viewer
  else props.viewer = viewer
  return touch({ ...b, cards: b.cards.map((x) => (x.id === id ? { ...x, props, updatedAt: now } : x)) }, now)
}

export type WidgetChild = { key: string; kind: 'doc' | 'thread'; title: string; body: string }

/** Persist the binding on the widget. A rerun must never overwrite an edited document or recreate a removed card. */
export function ensureWidgetChildren(board: Board, hostId: string, children: WidgetChild[]): Board {
  const host = cardOf(board, hostId)
  if (!host || (host.kind !== 'html' && !isThreadCard(host)) || host.archived) return board
  const bindings = { ...(host.props?.widgetCards as Record<string, string>) }
  let next = board
  for (const child of children) {
    if (!child.key || Object.hasOwn(bindings, child.key) || Object.keys(bindings).length >= 64) continue
    const { id, board: added } = addCard(next, {
      kind: child.kind, parentId: hostId, x: 0, y: 0,
      title: child.title || (child.kind === 'doc' ? 'Notes' : NEW),
      body: child.kind === 'doc' ? child.body : '',
    })
    Object.defineProperty(bindings, child.key, { value: id, enumerable: true })
    next = added
  }
  return next === board ? board : patchCard(next, hostId, () => ({
    ...host, props: { ...host.props, widgetCards: bindings }, updatedAt: next.updatedAt,
  }))
}

export function addThread(
  b: Board,
  at: { x: number; y: number } | { parentId: string },
  now = Date.now(),
): { board: Board; id: string } {
  if ('parentId' in at) {
    return addCard(b, { kind: 'thread', title: NEW, parentId: at.parentId, x: 0, y: 0 }, now)
  }
  return addCard(b, { kind: 'thread', title: NEW, x: at.x, y: at.y }, now)
}

/** Clear or move a parent's open panel when `goneIds` leave it: prefer `preferId`, else another subcard, else none. */
function fixActiveChild(c: Card, goneIds: Set<string>, cards: Card[], preferId?: string): Card {
  if (!c.activeChildId || !goneIds.has(c.activeChildId)) return c
  const next = (preferId && cards.some((k) => k.id === preferId && k.parentId === c.id && !k.archived) ? preferId : undefined) ??
    cards.find((k) => k.parentId === c.id && !k.archived && !goneIds.has(k.id))?.id
  if (next) return { ...c, activeChildId: next }
  const { activeChildId: _drop, ...rest } = c
  return rest
}

/** Expand a set of card ids to include any locked subcards attached underneath them (at any depth). */
function withLockedDescendants(cards: Card[], ids: Set<string>): Set<string> {
  let added = true
  while (added) {
    added = false
    for (const c of cards) {
      if (!ids.has(c.id) && c.lockedToParent && c.parentId && ids.has(c.parentId)) {
        ids.add(c.id)
        added = true
      }
    }
  }
  return ids
}

/**
 * Delete a card. Its subcards move up one level: onto the deleted card's parent, or onto the board when it was
 * top-level. Their own subcards stay attached to them. Locked subcards (Browser DevTools) are removed with it.
 */
export function removeCard(b: Board, id: string, now = Date.now()): Board {
  const target = cardOf(b, id)
  if (!target) return b
  const removed = withLockedDescendants(b.cards, new Set([id]))
  const rawParent = target.parentId ? cardOf(b, target.parentId) : undefined
  const newParent = rawParent && !rawParent.archived ? rawParent : undefined
  const movedIds = new Set(b.cards.filter((c) => !removed.has(c.id) && c.parentId && removed.has(c.parentId)).map((c) => c.id))
  let row = 0
  let cards = b.cards
    .filter((c) => !removed.has(c.id))
    .map((c) => {
      if (!movedIds.has(c.id)) return c
      if (newParent) return { ...c, parentId: newParent.id, updatedAt: now }
      if (c.archived) {
        const { parentId: _drop, ...rest } = c
        return { ...rest, updatedAt: now }
      }
      return { ...promoteCardRecord(c, { x: target.x, y: target.y + row++ * (FRAME_H / 2 + ROW_GAP / 2) }), updatedAt: now }
    })
  const firstMoved = b.cards.find((c) => movedIds.has(c.id) && !c.archived)?.id
  cards = cards.map((c) => fixActiveChild(c, removed, cards, c.id === newParent?.id ? firstMoved : undefined))
  return touch({ ...b, cards }, now)
}

export function moveCard(b: Board, id: string, x: number, y: number, now = Date.now()): Board {
  const pos = { x: Math.round(x), y: Math.round(y) }
  return patchCard(b, id, (c) => ({ ...c, ...pos, updatedAt: now }), now)
}

export function resizeCard(b: Board, id: string, rect: { x?: number; y?: number; w?: number; h?: number }, now = Date.now()): Board {
  return patchCard(
    b,
    id,
    (c) => ({
      ...c,
      ...(rect.x !== undefined ? { x: Math.round(rect.x) } : {}),
      ...(rect.y !== undefined ? { y: Math.round(rect.y) } : {}),
      ...(rect.w !== undefined ? { cardW: Math.round(rect.w) } : {}),
      ...(rect.h !== undefined ? { cardH: Math.round(rect.h) } : {}),
      updatedAt: now,
    }),
    now,
  )
}

export function renameCard(b: Board, id: string, title: string, now = Date.now()): Board {
  const clean = title.trim() || 'Untitled'
  return patchCard(b, id, (c) => ({ ...c, title: clean, updatedAt: now }), now)
}

/**
 * Open or close a card's side panel (its subcards, as tabs). Opening shows the subcard that was open last, else the
 * first one; a card without subcards has no panel. `open` forces a state; leave it out to toggle.
 */
export function toggleCardSidebar(b: Board, id: string, open?: boolean, now = Date.now()): Board {
  const c = cardOf(b, id)
  if (!c) return b
  const kids = childrenOf(b, id)
  const isOpen = Boolean(c.activeChildId && kids.some((k) => k.id === c.activeChildId))
  const want = open ?? !isOpen
  if (want === isOpen) return b
  if (!want) return selectCardChild(b, id, undefined, now)
  const next = kids.find((k) => k.id === c.lastChildId) ?? kids[0]
  return next ? selectCardChild(b, id, next.id, now) : b
}

/** Select which subcard is open in a parent's side panel (undefined closes the panel and remembers the tab). */
export function selectCardChild(b: Board, parentId: string, childId: string | undefined, now = Date.now()): Board {
  return patchCard(
    b,
    parentId,
    (c) => {
      if (!childId) {
        const { activeChildId, ...rest } = c
        return { ...rest, sidebarOpen: false, ...(activeChildId ? { lastChildId: activeChildId } : {}) }
      }
      return { ...c, activeChildId: childId, sidebarOpen: true }
    },
    now,
  )
}

/** Attach an existing card (and its whole subtree) as a subcard of `parentId` (e.g. dragged next to its right edge). */
export function attachCard(b: Board, cardId: string, parentId: string, now = Date.now()): Board {
  if (cardId === parentId) return b
  const card = cardOf(b, cardId)
  const parent = cardOf(b, parentId)
  if (!card || !parent || parent.archived || card.lockedToParent) return b
  // A card can't be attached inside its own subtree; attach to exactly the card it was dropped on (any depth).
  if (descendantsOf(b, cardId).some((d) => d.id === parentId)) return b
  const oldParentId = card.parentId
  const gone = new Set([cardId])
  const cards = b.cards.map((c) => {
    if (c.id === cardId) {
      // Its place in the old parent's tab row means nothing here: it goes last until moved.
      const { archived: _dropArch, tabOrder: _oldTab, ...rest } = c
      return { ...rest, parentId, sidebarOpen: false, updatedAt: now }
    }
    if (c.id === parentId) {
      return { ...c, activeChildId: cardId, updatedAt: now }
    }
    if (oldParentId && oldParentId !== parentId && c.id === oldParentId) {
      return fixActiveChild(c, gone, b.cards)
    }
    return c
  })
  return touch({ ...b, cards }, now)
}

/**
 * Put `cardId` among `parentId`'s tabs at `index` (counted in the tab row without it): a tab dragged within its row is
 * reordered, a card or tab from elsewhere is attached there. The row's order is kept from then on.
 */
export function moveTab(b: Board, cardId: string, parentId: string, index: number, now = Date.now()): Board {
  const card = cardOf(b, cardId)
  if (!card || cardId === parentId) return b
  if (card.lockedToParent && card.parentId !== parentId) return b
  let next = card.parentId === parentId ? b : attachCard(b, cardId, parentId, now)
  if (cardOf(next, cardId)?.parentId !== parentId) return b
  const row = childrenOf(next, parentId).filter((c) => c.id !== cardId)
  const at = Math.max(0, Math.min(Math.round(index), row.length))
  row.splice(at, 0, cardOf(next, cardId)!)
  const order = new Map(row.map((c, i) => [c.id, i]))
  next = {
    ...next,
    cards: next.cards.map((c) => {
      const o = order.get(c.id)
      if (o === undefined) return c
      if (c.id === parentId) return c
      return c.tabOrder === o && c.id !== cardId ? c : { ...c, tabOrder: o, updatedAt: now }
    }),
  }
  // The moved tab is the one shown.
  next = { ...next, cards: next.cards.map((c) => (c.id === parentId && c.activeChildId !== cardId ? { ...c, activeChildId: cardId, updatedAt: now } : c)) }
  return touch(next, now)
}

/** Promote a non-locked subcard out of its parent onto the board at `at`; its own subcards come with it. */
export function promoteCard(b: Board, cardId: string, at: { x: number; y: number }, now = Date.now()): Board {
  const card = cardOf(b, cardId)
  if (!card || card.lockedToParent) return b
  const oldParentId = card.parentId
  const gone = new Set([cardId])
  const cards = b.cards.map((c) => {
    if (c.id === cardId) return { ...promoteCardRecord(c, at), updatedAt: now }
    if (oldParentId && c.id === oldParentId) return fixActiveChild(c, gone, b.cards)
    return c
  })
  return touch({ ...b, cards }, now)
}

/**
 * Archive cards: they leave the board for the project sidebar's Archived list. Their subcards move up one level
 * (onto the nearest ancestor that stays, or onto the board); locked subcards are archived with them.
 */
export function archiveCards(b: Board, ids: Iterable<string>, now = Date.now()): Board {
  const set = new Set([...ids].filter((id) => {
    const c = cardOf(b, id)
    return Boolean(c && !c.archived)
  }))
  if (!set.size) return b
  withLockedDescendants(b.cards.filter((c) => !c.archived), set)
  const stayingAncestor = (archivedId: string): string | undefined => {
    const seen = new Set([archivedId])
    let p = cardOf(b, archivedId)?.parentId
    while (p && !seen.has(p)) {
      seen.add(p)
      const card = cardOf(b, p)
      if (!card) return undefined
      if (!set.has(p) && !card.archived) return p
      p = card.parentId
    }
    return undefined
  }
  const movedTo = new Map<string, string>()
  const promotedRows = new Map<string, number>()
  const cards = b.cards.map((c) => {
    if (set.has(c.id)) {
      const { activeChildId: _drop, ...rest } = c
      return { ...rest, archived: true, sidebarOpen: false, updatedAt: now }
    }
    if (!c.archived && c.parentId && set.has(c.parentId)) {
      const np = stayingAncestor(c.parentId)
      if (np) {
        if (!movedTo.has(np)) movedTo.set(np, c.id)
        return { ...c, parentId: np, updatedAt: now }
      }
      const anchor = rootOfCard(b, cardOf(b, c.parentId)!)
      const row = promotedRows.get(anchor.id) ?? 0
      promotedRows.set(anchor.id, row + 1)
      return {
        ...promoteCardRecord(c, { x: anchor.x + 40, y: anchor.y + 40 + row * (FRAME_H / 2 + ROW_GAP / 2) }),
        updatedAt: now,
      }
    }
    return c
  })
  const finalCards = cards.map((c) => fixActiveChild(c, set, cards, movedTo.get(c.id)))
  return touch({ ...b, cards: finalCards }, now)
}

/** Restore an archived card back onto the board. */
export function restoreCard(b: Board, id: string, now = Date.now()): Board {
  const c = cardOf(b, id)
  if (!c?.archived) return b
  const { archived: _dropArch, ...rest } = c
  const parent = rest.parentId ? cardOf(b, rest.parentId) : undefined
  if (rest.parentId && (!parent || parent.archived)) {
    const promoted = promoteCardRecord(rest, freeSpotNear(b, rest.x || 120, rest.y || 120, cardNodeWidth(rest)))
    return patchCard(b, id, () => ({ ...promoted, updatedAt: now }), now)
  }
  const next = patchCard(b, id, () => ({ ...rest, updatedAt: now }), now)
  if (rest.parentId) {
    return patchCard(next, rest.parentId, (p) => ({ ...p, activeChildId: id }), now)
  }
  return next
}

// ─── Drawings ────────────────────────────────────────────────────────────────

export function addDrawing(
  b: Board,
  shape: Omit<DrawingShape, 'id' | 'createdAt'> & { id?: string },
  now = Date.now(),
): { board: Board; id: string } {
  const id = shape.id ?? newId('d')
  const next: DrawingShape = { ...shape, id, createdAt: now }
  return { board: touch({ ...b, drawings: [...b.drawings, next] }, now), id }
}

export function removeDrawings(b: Board, ids: Iterable<string>, now = Date.now()): Board {
  const gone = new Set(ids)
  if (!gone.size) return b
  const next = b.drawings.filter((d) => !gone.has(d.id))
  return next.length === b.drawings.length ? b : touch({ ...b, drawings: next }, now)
}

export function updateDrawing(b: Board, id: string, patch: Partial<Omit<DrawingShape, 'id' | 'createdAt'>>, now = Date.now()): Board {
  const d = b.drawings.find((x) => x.id === id)
  if (!d) return b
  const next = { ...d, ...patch }
  if (next.kind === 'text' && !(next.text ?? '').trim()) return removeDrawings(b, [id], now)
  return touch({ ...b, drawings: b.drawings.map((x) => (x.id === id ? next : x)) }, now)
}

export function undoDrawing(b: Board, now = Date.now()): Board {
  if (!b.drawings.length) return b
  return touch({ ...b, drawings: b.drawings.slice(0, -1) }, now)
}

export function moveDrawings(b: Board, ids: Iterable<string>, dx: number, dy: number, now = Date.now()): Board {
  const set = new Set(ids)
  const rdx = Math.round(dx)
  const rdy = Math.round(dy)
  if (!set.size || (!rdx && !rdy) || !b.drawings.some((d) => set.has(d.id))) return b
  return touch(
    {
      ...b,
      drawings: b.drawings.map((d) => {
        if (!set.has(d.id)) return d
        return {
          ...d,
          x: d.x + rdx,
          y: d.y + rdy,
          ...(d.points ? { points: d.points.map((p) => ({ x: p.x + rdx, y: p.y + rdy })) } : {}),
        }
      }),
    },
    now,
  )
}

// ─── Chat Drag-Out → Standalone Doc / HTML / Chart Card ──────────────────────

function renderChartHtml(kind: 'bar' | 'timeline', body: string, title: string): string {
  const lines = body
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  if (kind === 'bar') {
    const items = lines
      .map((l) => {
        const idx = l.indexOf(':')
        if (idx < 0) return null
        const label = l.slice(0, idx).trim()
        const rawVal = l.slice(idx + 1).trim()
        const num = Number.parseFloat(rawVal.replace(/[^0-9.-]/g, ''))
        return Number.isFinite(num) ? { label, num, rawVal } : null
      })
      .filter((x): x is { label: string; num: number; rawVal: string } => Boolean(x))
    const max = Math.max(1, ...items.map((i) => Math.abs(i.num)))
    const rows = items
      .map(
        (it, idx) =>
          `<div class="row"><div class="lbl">${escapeHtml(it.label)}</div><div class="track"><div class="fill" style="width:${Math.max(4, Math.round((Math.abs(it.num) / max) * 100))}%;background:var(--chart-${(idx % 6) + 1}, #f2ab74)"></div></div><div class="val">${escapeHtml(it.rawVal)}</div></div>`,
      )
      .join('')
    return `<style>body{padding:16px;font:13px/1.45 var(--font-sans)}.title{font-size:15px;font-weight:600;margin:0 0 14px}.row{display:grid;grid-template-columns:minmax(90px,150px) 1fr auto;gap:10px;align-items:center;margin:8px 0}.lbl{color:var(--foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.track{height:12px;border-radius:999px;background:var(--muted);overflow:hidden}.fill{height:100%;border-radius:999px}.val{font-family:var(--font-mono);color:var(--muted-foreground);font-size:12px}</style><h2 class="title">${escapeHtml(title)}</h2>${rows}`
  }
  const rows = lines
    .map((l) => {
      const idx = l.indexOf(':')
      const when = idx >= 0 ? l.slice(0, idx).trim() : ''
      const what = idx >= 0 ? l.slice(idx + 1).trim() : l
      return `<div class="step"><div class="dot"></div><div>${when ? `<div class="when">${escapeHtml(when)}</div>` : ''}<div class="what">${escapeHtml(what)}</div></div></div>`
    })
    .join('')
  return `<style>body{padding:16px;font:13px/1.5 var(--font-sans)}.title{font-size:15px;font-weight:600;margin:0 0 14px}.step{display:flex;gap:12px;align-items:flex-start;padding:8px 0;border-left:2px solid var(--border);margin-left:6px;padding-left:14px;position:relative}.dot{position:absolute;left:-6px;top:13px;width:10px;height:10px;border-radius:50%;background:var(--primary)}.when{font-size:11.5px;font-weight:600;color:var(--primary);text-transform:uppercase;letter-spacing:.04em}.what{color:var(--foreground)}</style><h2 class="title">${escapeHtml(title)}</h2>${rows}`
}

/**
 * Create a standalone board card from content dragged out of a chat reply (never creates a fork):
 * - Fenced `html` or raw HTML snippet → `html` card
 * - Fenced `bar` / `timeline` chart block → rendered `html` chart card
 * - One image on its own → `image` card showing that file (`images` says where each image's file is in the project)
 * - Markdown/plain text, with or without images → one `doc` card (image links rewritten to point at the files)
 */
export function createCardFromChatDrop(
  b: Board,
  rawContent: string,
  at: { x: number; y: number },
  now = Date.now(),
  images?: Map<string, ResolvedImage>,
): { board: Board; id: string; kind: 'doc' | 'html' | 'image'; html?: string } {
  const trimmed = rawContent.replace(/\r\n/g, '\n').trim()
  const fence = /^```([a-zA-Z0-9_-]*)\n([\s\S]*?)\n```$/.exec(trimmed)
  if (fence) {
    const lang = fence[1].toLowerCase()
    const inner = fence[2].trim()
    if (lang === 'html' || lang === 'svg') {
      const title = lang === 'svg' ? 'SVG Graphic' : 'HTML Element'
      const res = addCard(b, { kind: 'html', title, body: inner, x: at.x, y: at.y }, now)
      return { board: res.board, id: res.id, kind: 'html', html: inner }
    }
    if (lang === 'bar' || lang === 'timeline') {
      const title = lang === 'bar' ? 'Bar Chart' : 'Timeline'
      const html = renderChartHtml(lang, inner, title)
      const res = addCard(b, { kind: 'html', title, body: html, x: at.x, y: at.y }, now)
      return { board: res.board, id: res.id, kind: 'html', html }
    }
  }
  if (/^<!doctype\s+html|^<html\b|^<svg\b/i.test(trimmed)) {
    const res = addCard(b, { kind: 'html', title: 'HTML Element', body: trimmed, x: at.x, y: at.y }, now)
    return { board: res.board, id: res.id, kind: 'html', html: trimmed }
  }
  const plan = images?.size ? planImageDrop(trimmed, images) : undefined
  if (plan?.kind === 'image') {
    const res = addCard(
      b,
      { kind: 'image', title: plan.title, ...(plan.file ? { props: { file: plan.file } } : { asset: plan.url }), x: at.x, y: at.y },
      now,
    )
    return { board: res.board, id: res.id, kind: 'image' }
  }
  if (plan?.kind === 'doc') {
    const res = addCard(b, { kind: 'doc', title: dropTitle(plan.markdown), body: plan.markdown, x: at.x, y: at.y }, now)
    return { board: res.board, id: res.id, kind: 'doc' }
  }
  const res = addCard(b, { kind: 'doc', title: dropTitle(trimmed), body: trimmed, x: at.x, y: at.y }, now)
  return { board: res.board, id: res.id, kind: 'doc' }
}

function dropTitle(markdown: string): string {
  // A section dragged out (heading + its text) is named after its heading.
  const lead = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(markdown.trimStart().split('\n')[0] ?? '')
  const source = lead ? lead[1] : markdown
  const plain = htmlToPlainText(markdownToHtml(source.replace(/!\[[^\]]*\]\([^)]*\)/g, ' '))).replace(/\s+/g, ' ').trim()
  return plain.length > 48 ? plain.slice(0, 45).trimEnd() + '…' : plain || 'Note'
}

// ─── Thread Messages & Forks ─────────────────────────────────────────────────

export function sendMessage(
  b: Board,
  threadId: string,
  text: string,
  quote?: string,
  refs?: MessageRef[],
  now = Date.now(),
  skillPath?: string,
): { board: Board; replyId: string } {
  const replyId = newId('m')
  const leading = text.length - text.trimStart().length
  const cleanRefs = refs?.length ? refs.map((ref) => normalizeRef(
    ref.offset === undefined ? ref : { ...ref, offset: ref.offset - leading },
  )) : undefined
  const board = patchCard(
    b,
    threadId,
    (c) => {
      if (!isThreadCard(c)) return c
      const tp = threadPropsOf(c)
      const nextTitle = c.title === NEW && !tp.messages.length ? titleFrom(text) : c.title
      const nextProps: ThreadProps = {
        ...tp,
        messages: [
          ...tp.messages,
          { id: newId('m'), role: 'user', text: text.trim(), at: now, ...(skillPath ? { skillPaths: [skillPath] } : {}), ...(quote ? { quote } : {}), ...(cleanRefs ? { refs: cleanRefs } : {}) },
          { id: replyId, role: 'agent', text: '', at: now, startedAt: now, status: 'running', items: [] },
        ],
      }
      return { ...c, title: nextTitle, props: nextProps as unknown as Record<string, unknown>, updatedAt: now }
    },
    now,
  )
  return { board, replyId }
}

export function settled(messages: Message[]): Message[] {
  const out: Message[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'user' && messages[i + 1]?.role === 'agent' && messages[i + 1].status) continue
    if (m.role === 'agent' && m.status) continue
    out.push(m)
  }
  return out
}

/** Open an unsent, quoted thread beside a card. Only a message has a provider session fork point. */
export function forkThread(
  b: Board,
  cardId: string,
  messageId: string | undefined,
  quote: string,
  now = Date.now(),
  plainText = messageId === undefined,
): { board: Board; id?: string } {
  const parent = cardOf(b, cardId)
  if (!parent || parent.archived || !quote.trim()) return { board: b }
  const short = (plainText ? quote : htmlToPlainText(markdownToHtml(quote))).replace(/\s+/g, ' ').trim()
  const title = short.length > 50 ? short.slice(0, 47).trimEnd() + '…' : short || 'Fork'
  const props: ThreadProps = { messages: [], forkOf: { cardId, quote, plainText: true } }
  if (messageId !== undefined) {
    if (!isThreadCard(parent)) return { board: b }
    const tp = threadPropsOf(parent)
    const idx = tp.messages.findIndex((m) => m.id === messageId)
    if (idx < 0) return { board: b }
    const target = tp.messages[idx]
    props.forkOf = {
      threadId: cardId, messageId, quote,
      ...(plainText ? { plainText: true } : {}),
      ...(target.providerMessageId ? { providerMessageId: target.providerMessageId } : {}),
      ...(target.providerTurnId ? { providerTurnId: target.providerTurnId } : {}),
    }
    if (tp.agentProvider) props.agentProvider = tp.agentProvider
    const upTo = settled(tp.messages.slice(0, idx + 1))
    props.context = [tp.context, transcript(upTo)].filter(Boolean).join('\n\n')
  }
  return addCard(b, { kind: 'thread', title, props, parentId: cardId, x: 0, y: 0 }, now)
}

/** Promote a fork card into an editable Doc card. */
export function convertForkToDoc(b: Board, forkId: string, now = Date.now()): { board: Board; docId?: string } {
  const fork = cardOf(b, forkId)
  if (!fork || !isThreadCard(fork)) return { board: b }
  const tp = threadPropsOf(fork)
  if (!tp.forkOf) return { board: b }
  const root = rootOfCard(b, fork)
  const spot = fork.parentId
    ? freeSpotNear(b, root.x + cardNodeWidth(root) + 60, root.y)
    : { x: fork.x, y: fork.y }
  const created = addCard(
    b,
    {
      kind: 'doc',
      title: fork.title || 'Untitled note',
      body: tp.forkOf.quote,
      x: spot.x,
      y: spot.y,
    },
    now,
  )
  const next = attachCard(created.board, forkId, created.id, now)
  return { board: next, docId: created.id }
}

/** Where an agent puts a card it makes: attached to its thread ("subcard") or on the board beside it ("board"). */
export type AgentCardPlacement = 'subcard' | 'board'

/**
 * Add a card an agent made for `threadId` (MCP card_create, terminal_open, browser_open, or a parsed reply artifact).
 * "subcard" (default) attaches it to the thread and opens it in the thread's side panel; "board" puts it on the board
 * as its own card, in a free spot right of `near` (default: the thread). It is recorded on the thread's running reply,
 * which links to it.
 */
export function addAgentCard(
  b: Board,
  threadId: string | undefined,
  spec: Omit<CardCreateSpec, 'x' | 'y' | 'parentId'> & { placement?: AgentCardPlacement | 'main'; near?: string },
  now = Date.now(),
): { board: Board; id: string; placement: AgentCardPlacement } {
  const { placement: wanted, near, ...card } = spec
  const t = cardOf(b, threadId)
  const nearCard = cardOf(b, near)
  // "main" was the old swap-with-the-thread placement; it now means a card of its own on the board.
  const placement: AgentCardPlacement = !t || wanted === 'board' || wanted === 'main' ? 'board' : 'subcard'
  let res: { board: Board; id: string }
  if (placement === 'subcard') {
    res = addCard(b, { ...card, parentId: t!.id, x: 0, y: 0 }, now)
  } else {
    const w = cardNodeWidth({ kind: card.kind, props: card.props } as Card)
    const spot = spotBeside(b, nearCard && !nearCard.archived ? nearCard.id : t?.id, w)
    res = addCard(b, { ...card, x: spot.x, y: spot.y }, now)
  }
  const board = t ? recordReplyCard(res.board, t.id, res.id) : res.board
  return { board, id: res.id, placement }
}

/** Create a doc or HTML card for `threadId` (MCP `card_create`, parsed reply artifacts); see addAgentCard. */
export function createThreadSubcard(
  b: Board,
  threadId: string,
  spec: { kind: 'doc' | 'html'; title: string; content: string; placement?: AgentCardPlacement | 'main'; near?: string; file?: string },
  now = Date.now(),
): { board: Board; id: string; placement: AgentCardPlacement; html?: string } {
  const isDoc = spec.kind === 'doc'
  // A doc whose content is already in its file (`file`) keeps no body; otherwise the body is written to a file later.
  const body = isDoc ? (spec.file ? '' : toDocHtml(spec.content, spec.title)) : spec.content
  const res = addAgentCard(
    b,
    threadId,
    {
      kind: spec.kind,
      title: spec.title,
      body,
      ...(isDoc && spec.file ? { props: { file: spec.file } } : {}),
      placement: spec.placement,
      near: spec.near,
    },
    now,
  )
  return { ...res, ...(spec.kind === 'html' ? { html: spec.content } : {}) }
}

/** Record a card the agent made on the thread's running reply (no-op when no reply is running). */
export function recordReplyCard(b: Board, threadId: string, cardId: string): Board {
  const t = cardOf(b, threadId)
  if (!t || !isThreadCard(t)) return b
  const msgs = threadPropsOf(t).messages
  let msg: Message | undefined
  for (let i = msgs.length - 1; i >= 0 && !msg; i--) if (msgs[i].role === 'agent' && msgs[i].status === 'running') msg = msgs[i]
  if (!msg) return b
  const existing = msg.createdCards ?? []
  if (existing.includes(cardId)) return b
  return patchMessage(b, threadId, msg.id, { createdCards: [...existing, cardId] }, b.updatedAt)
}

/** Update an existing doc or HTML card in place (used by MCP `card_update`). */
export function updateCardContent(
  b: Board,
  cardId: string,
  patch: { title?: string; content?: string },
  now = Date.now(),
): { board: Board; html?: string } {
  const existing = cardOf(b, cardId)
  if (!existing || (cardKind(existing) !== 'doc' && existing.kind !== 'html')) return { board: b }
  const nextTitle = patch.title?.trim() || existing.title
  const nextBody =
    patch.content !== undefined
      ? cardKind(existing) === 'doc'
        ? toDocHtml(patch.content, nextTitle)
        : patch.content
      : existing.body
  const htmlFile = existing.kind === 'html' ? existing.htmlFile || `.codeboard/elements/${existing.id}/index.html` : existing.htmlFile
  const board = patchCard(
    b,
    cardId,
    (c) => ({
      ...c,
      title: nextTitle,
      body: nextBody,
      ...(cardKind(c) === 'doc' && patch.content !== undefined ? { format: 'html' as const } : {}),
      ...(htmlFile ? { htmlFile } : {}),
      updatedAt: now,
    }),
    now,
  )
  return { board, ...(existing.kind === 'html' && patch.content !== undefined ? { html: patch.content } : {}) }
}

function settleTraceItems(items: TraceItem[] | undefined, terminal: 'completed' | 'failed' | 'interrupted'): TraceItem[] | undefined {
  if (!items?.length) return items
  return items.map((it) => {
    if (it.kind === 'text' || it.kind === 'reasoning') {
      return it.streaming ? { ...it, streaming: false } : it
    }
    if (it.kind === 'tool' || it.kind === 'fileChange') {
      if (it.status === 'pending' || it.status === 'running') {
        return { ...it, status: terminal === 'completed' ? 'failed' : terminal }
      }
      return it
    }
    if (it.kind === 'request' && it.status === 'pending') {
      return { ...it, status: 'cancelled' }
    }
    if (it.kind === 'notice' && (it.status === 'pending' || it.status === 'running')) {
      return { ...it, status: terminal }
    }
    return it
  })
}

/**
 * Put the agent's reply in.
 * Handles both plain replies (MCP flow) and legacy marker replies:
 * if a reply creates a doc/HTML element, it becomes an attached subcard of the thread.
 */
export function finishReplyDetailed(
  b: Board,
  threadId: string,
  replyId: string,
  raw: string,
  now = Date.now(),
  meta?: {
    providerMessageId?: string
    providerTurnId?: string
    changedFiles?: string[]
    usage?: TurnUsage
    model?: string
    finishedAt?: number
  },
): { board: Board; writtenHtml?: { id: string; html: string } } {
  const t = cardOf(b, threadId)
  if (!t || !isThreadCard(t)) return { board: b }
  const reply = parseReply(raw)
  let board = b
  let wrote = false
  let wroteKind: 'doc' | 'html' | undefined
  let writtenHtml: { id: string; html: string } | undefined

  if (reply.artifact) {
    wrote = true
    wroteKind = reply.artifact.kind
    const kids = childrenOf(board, t.id).filter((k) => cardKind(k) === reply.artifact!.kind)
    const wantTitle = reply.artifact.title.trim().toLowerCase()
    const existing = kids.find((k) => k.title.trim().toLowerCase() === wantTitle) ?? (kids.length === 1 ? kids[0] : undefined)
    if (existing) {
      const upd = updateCardContent(board, existing.id, { title: reply.artifact.title, content: reply.artifact.body }, now)
      board = upd.board
      if (upd.html !== undefined) writtenHtml = { id: existing.id, html: upd.html }
    } else {
      const created = createThreadSubcard(board, threadId, { kind: reply.artifact.kind, title: reply.artifact.title, content: reply.artifact.body }, now)
      board = created.board
      if (created.html !== undefined) writtenHtml = { id: created.id, html: created.html }
    }
  }

  const curMsg = threadPropsOf(cardOf(board, threadId)!).messages.find((m) => m.id === replyId)
  const text = reply.text || (wrote ? `Wrote **${reply.artifact!.title}**.` : 'The agent returned nothing.')
  const settledItems = settleTraceItems(curMsg?.items, 'completed')
  board = patchMessage(
    board,
    threadId,
    replyId,
    {
      text,
      status: undefined,
      error: undefined,
      at: now,
      finishedAt: meta?.finishedAt ?? now,
      ...(settledItems ? { items: settledItems } : {}),
      ...(wrote ? { wroteArtifact: true, wroteArtifactKind: wroteKind } : {}),
      ...(meta?.providerMessageId ? { providerMessageId: meta.providerMessageId } : {}),
      ...(meta?.providerTurnId ? { providerTurnId: meta.providerTurnId } : {}),
      ...(meta?.changedFiles?.length ? { changedFiles: meta.changedFiles } : {}),
      ...(meta?.usage ? { usage: meta.usage } : {}),
      ...(meta?.model ? { model: meta.model } : {}),
    },
    now,
  )
  return { board, writtenHtml }
}


// Streamed command output (a dev server, a long build) keeps only its last part, like the final output the runtimes
// send; otherwise it grows without limit and is saved in board.json with every chunk.
const MAX_STREAMED_OUTPUT = 16_000

function streamedOutput(prev: string | undefined, chunk: string | undefined): string {
  const out = (prev || '') + (chunk || '')
  return out.length > MAX_STREAMED_OUTPUT ? '[Earlier output truncated]\n\n' + out.slice(out.length - MAX_STREAMED_OUTPUT) : out
}
/** Create-or-replace a structured TraceItem by item.id on an in-flight reply. */
export function upsertReplyItem(
  b: Board,
  threadId: string,
  replyId: string,
  item: TraceItem,
  mode: 'upsert' | 'append_text' | 'append_output' = 'upsert',
): Board {
  const t = cardOf(b, threadId)
  if (!t || !isThreadCard(t)) return b
  const tp = threadPropsOf(t)
  const msg = tp.messages.find((m) => m.id === replyId)
  if (!msg) return b
  const curItems = msg.items ?? []
  const idx = curItems.findIndex((x) => x.id === item.id)
  let nextItems: TraceItem[]
  if (idx < 0) {
    nextItems = [...curItems, item]
  } else {
    const prev = curItems[idx]
    let merged: TraceItem = item
    if (mode === 'append_text' && (prev.kind === 'text' || prev.kind === 'reasoning') && prev.kind === item.kind) {
      merged = {
        ...prev,
        ...item,
        ...(prev.kind === 'reasoning' && item.kind === 'reasoning'
          ? { title: item.title !== undefined ? item.title : prev.title }
          : {}),
        text: (prev.text || '') + (item.text || ''),
      } as TraceItem
    } else if (prev.kind === 'tool' && item.kind === 'tool') {
      merged = {
        ...prev,
        ...item,
        input: item.input !== undefined ? item.input : prev.input,
        output: mode === 'append_output' ? streamedOutput(prev.output, item.output) : item.output !== undefined ? item.output : prev.output,
        exitCode: item.exitCode !== undefined ? item.exitCode : prev.exitCode,
        filePath: item.filePath !== undefined ? item.filePath : prev.filePath,
        title: item.title !== undefined ? item.title : prev.title,
      }
    } else if (prev.kind === 'fileChange' && item.kind === 'fileChange') {
      merged = {
        ...prev,
        ...item,
        patch: item.patch !== undefined ? item.patch : prev.patch,
        additions: item.additions !== undefined ? item.additions : prev.additions,
        deletions: item.deletions !== undefined ? item.deletions : prev.deletions,
      }
    }
    nextItems = curItems.map((x, i) => (i === idx ? merged : x))
  }
  const textItems = nextItems.filter((x): x is Extract<TraceItem, { kind: 'text' }> => x.kind === 'text')
  const latestText = textItems.length ? textItems.map((x) => x.text).join('\n\n') : msg.text
  const nextChangedFiles =
    item.kind === 'fileChange' && item.path
      ? [...new Set([...(msg.changedFiles ?? []), item.path])]
      : msg.changedFiles
  return patchMessage(
    b,
    threadId,
    replyId,
    {
      items: nextItems,
      ...(latestText !== msg.text ? { text: latestText } : {}),
      ...(nextChangedFiles !== msg.changedFiles ? { changedFiles: nextChangedFiles } : {}),
    },
    b.updatedAt,
  )
}

/** Update token usage and/or active model on an in-flight reply. */
export function updateReplyUsage(b: Board, threadId: string, replyId: string, usage?: TurnUsage, model?: string): Board {
  if (!usage && !model) return b
  const t = cardOf(b, threadId)
  if (!t || !isThreadCard(t)) return b
  const tp = threadPropsOf(t)
  const msg = tp.messages.find((m) => m.id === replyId)
  if (!msg) return b
  return patchMessage(
    b,
    threadId,
    replyId,
    {
      ...(usage ? { usage: { ...(msg.usage ?? {}), ...usage } } : {}),
      ...(model ? { model } : {}),
    },
    b.updatedAt,
  )
}

/** Mark an inline approval or user-question trace item as resolved or cancelled. */
export function resolveReplyRequest(
  b: Board,
  threadId: string,
  replyId: string,
  requestId: string,
  resolution: string,
  status: 'resolved' | 'cancelled' = 'resolved',
  now = Date.now(),
): Board {
  const t = cardOf(b, threadId)
  if (!t || !isThreadCard(t)) return b
  const tp = threadPropsOf(t)
  const msg = tp.messages.find((m) => m.id === replyId)
  if (!msg?.items?.length) return b
  let changed = false
  const nextItems = msg.items.map((it) => {
    if (it.kind === 'request' && it.requestId === requestId) {
      changed = true
      return { ...it, status, resolution }
    }
    return it
  })
  if (!changed) return b
  return patchMessage(b, threadId, replyId, { items: nextItems }, now)
}

/** Record an edited file path on an in-flight reply. */
export function recordReplyFileChange(b: Board, threadId: string, replyId: string, file: string): Board {
  if (!file) return b
  const t = cardOf(b, threadId)
  if (!t || !isThreadCard(t)) return b
  const tp = threadPropsOf(t)
  const msg = tp.messages.find((m) => m.id === replyId)
  if (!msg || msg.status !== 'running') return b
  const existing = msg.changedFiles ?? []
  if (existing.includes(file)) return b
  return patchMessage(b, threadId, replyId, { changedFiles: [...existing, file] }, b.updatedAt)
}

export const failReply = (b: Board, threadId: string, replyId: string, error: string, now = Date.now()) => {
  const t = cardOf(b, threadId)
  const curMsg = t && isThreadCard(t) ? threadPropsOf(t).messages.find((m) => m.id === replyId) : undefined
  const settledItems = settleTraceItems(curMsg?.items, 'failed')
  return patchMessage(b, threadId, replyId, { status: 'failed', error, finishedAt: now, ...(settledItems ? { items: settledItems } : {}) }, now)
}

export const cancelReply = (b: Board, threadId: string, replyId: string, now = Date.now()) => {
  const t = cardOf(b, threadId)
  const curMsg = t && isThreadCard(t) ? threadPropsOf(t).messages.find((m) => m.id === replyId) : undefined
  const settledItems = settleTraceItems(curMsg?.items, 'interrupted')
  return patchMessage(b, threadId, replyId, { status: 'cancelled', finishedAt: now, ...(settledItems ? { items: settledItems } : {}) }, now)
}

export const retryReply = (b: Board, threadId: string, replyId: string, now = Date.now()) =>
  patchMessage(
    b,
    threadId,
    replyId,
    {
      status: 'running',
      error: undefined,
      text: '',
      items: [],
      startedAt: now,
      finishedAt: undefined,
      usage: undefined,
      changedFiles: undefined,
      createdCards: undefined,
      wroteArtifact: undefined,
      wroteArtifactKind: undefined,
      providerMessageId: undefined,
      providerTurnId: undefined,
    },
    now,
  )
