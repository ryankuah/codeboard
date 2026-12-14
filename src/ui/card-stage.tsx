// Flat zero-unmount CardStage: every non-archived card mounts ONCE keyed by card.id
// and never changes DOM parent across canvas, attached side panels, and viewport pickup.
// - A card's layers button opens its side panel; the panel's tab row lists the card's subcards (switch, drag out, add)
// - Attached subcard panels sit flush on the right edge with independent width & height resizing
// - Unified group z-ordering: selecting a subpanel raises its parent card with it as one unit
// - Dragging a standalone card next to a card's right edge docks it as a hidable subcard
// - Dragging an attached (non-locked) panel away promotes it into a standalone card
// - Dragging any card onto a Thread card inserts a reference chip in its chat composer
import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { WidgetLayout, type WidgetSlot } from './widget-cards'
import { forkHighlightedText } from './card-selection'
import type { Viewport } from '@xyflow/react'
import {
  Archive,
  ArrowUpRight,
  Bug,
  FilePlus2,
  GitBranch,
  Layers,
  Loader2,
  Lock,
  MapPin,
  Maximize2,
  MessageSquarePlus,
  MoreHorizontal,
  PanelRight,
  Pin,
  Plus,
  Terminal,
  Trash2,
  Undo2,
  X,
} from 'lucide-react'
import { getCardCore } from '../core/cards'
import { extOf } from '../core/files'
import type { Board, Card, MessageRef } from '../core/model'
import {
  cardKind,
  cardNodeWidth,
  cardOf,
  childrenOf,
  descendantsOf,
  hasRunningDescendant,
  isRunning,
  isThreadCard,
  rootOfCard,
  threadPropsOf,
} from '../core/model'
import { cardRefOf } from './card-ref'
import { getCardUI, renderCardIcon } from './card-registry'
import { isTerminalRunning, subscribeTerminals } from './cards/terminal-card'
import { CardQuestionPrompt } from './chat'
import type { AgentControlProps } from './connections'
import { dropTargetAt, setDropSelect, showDropHint } from './drop-targets'
import type { DropTarget } from './drop-targets'
import { CardBodyView } from './frames'
import type { FrameActions } from './frames'
import type { CardRect } from './board-nodes'

export type PickedUpState = {
  /** Screen coordinates relative to the canvas container. */
  x: number
  y: number
  w?: number
  h?: number
  z: number
  fromParentId?: string
}

export type DropIntent =
  | { kind: 'reference'; targetId: string; targetTitle: string }
  | { kind: 'attach'; targetId: string; targetTitle: string }
  /** Into a side panel's tab row, at `index` among its tabs (a tab of that row is reordered). */
  | { kind: 'tab'; targetId: string; targetTitle: string; index: number; row: HTMLElement }
  /** Into a card's content (an image card into a doc): the target card says what happens. */
  | { kind: 'insert'; targetId: string; targetTitle: string; label: string; target: DropTarget; el: HTMLElement }
  | null

/** What letting go does, for the dragged tab's ghost. */
function intentHint(intent: DropIntent): string {
  if (!intent) return 'Detach to board'
  if (intent.kind === 'reference') return `Reference in ${intent.targetTitle}`
  if (intent.kind === 'attach') return `Attach to ${intent.targetTitle}`
  if (intent.kind === 'tab') return `Move to ${intent.targetTitle} tabs`
  return intent.label
}

/** Show where a tab would go in a tab row (a gap before the tab at `index`, or after the last), or clear it. */
function showTabGap(intent: DropIntent, draggedId: string) {
  for (const el of document.querySelectorAll('.panel-tab.gap-before, .panel-tab.gap-after')) el.classList.remove('gap-before', 'gap-after')
  if (intent?.kind !== 'tab') return
  const tabs = Array.from(intent.row.querySelectorAll<HTMLElement>('.panel-tab[data-tab-id]')).filter((t) => t.dataset.tabId !== draggedId)
  if (!tabs.length) return
  if (intent.index < tabs.length) tabs[intent.index].classList.add('gap-before')
  else tabs[tabs.length - 1].classList.add('gap-after')
}

/** The tab row under the point, and where among its tabs (without the dragged one) a drop would go. */
function tabRowAt(clientX: number, clientY: number, draggedId: string): { parentId: string; index: number; row: HTMLElement } | null {
  for (const el of document.elementsFromPoint(clientX, clientY)) {
    const row = (el as HTMLElement).closest?.<HTMLElement>('.panel-tabs[data-tabs-parent]')
    if (!row) continue
    const tabs = Array.from(row.querySelectorAll<HTMLElement>('.panel-tab[data-tab-id]')).filter((t) => t.dataset.tabId !== draggedId)
    const index = tabs.filter((t) => {
      const r = t.getBoundingClientRect()
      return r.left + r.width / 2 < clientX
    }).length
    return { parentId: row.dataset.tabsParent!, index, row }
  }
  return null
}

/**
 * Hovering a card's closed side-panel button while dragging opens the panel after a moment, so a card can go into
 * its tab row. One per drag.
 */
const SPRING_OPEN_MS = 400
function springOpener(open: (cardId: string) => void) {
  let over: string | null = null
  let timer = 0
  const cancel = () => {
    window.clearTimeout(timer)
    over = null
  }
  return {
    at(x: number, y: number) {
      // Every layer under the point: a card dragged by its header is itself the topmost element there.
      const btn = document
        .elementsFromPoint(x, y)
        .map((el) => el.closest<HTMLElement>('.sidebar-toggle-btn.has-subcards:not(.on)'))
        .find(Boolean)
      const id = btn?.closest<HTMLElement>('[data-frame-id]')?.dataset.frameId ?? null
      if (id === over) return
      cancel()
      if (!id) return
      over = id
      timer = window.setTimeout(() => {
        if (over === id) open(id)
        over = null
      }, SPRING_OPEN_MS)
    },
    cancel,
  }
}

type Embedded = WidgetSlot & { hostId: string }
type CardPlacement = {
  embedded?: Embedded
  mode: 'canvas' | 'picked' | 'child-canvas' | 'child-picked' | 'hidden'
  x: number
  y: number
  w: number
  h?: number
  minH?: number
  zIndex: number
  visible: boolean
}

export type CardStageProps = {
  board: Board
  codebasePath?: string
  viewportRef: React.MutableRefObject<Viewport>
  registerViewportSync(fn: (vp: Viewport) => void): () => void
  measuredRef: React.MutableRefObject<Record<string, { width: number; height: number }>>
  selectedIds: Set<string>
  soleSelected: string | null
  autoFocusId: string | null
  pendingRefsByCard: Record<string, MessageRef[]>
  onConsumedCardRefs(cardId: string): void
  pickedUp: Record<string, PickedUpState>
  codeIds: Set<string>
  isCanvasDragging: boolean
  agentControls: AgentControlProps
  actions: FrameActions
  screenToFlow(pt: { x: number; y: number }): { x: number; y: number }
  onSelectCard(id: string, additive?: boolean): void
  onOpenCard(id: string): void
  onToggleCode(id: string, show: boolean): void
  onMoveCard(id: string, x: number, y: number): void
  onResizeCard(id: string, rect: CardRect): void
  onCardContextMenu(id: string, x: number, y: number): void
  onPickupCard(id: string, currentRect?: { x: number; y: number; w: number; h: number }): void
  onPlacePickedCard(id: string): void
  onReturnPickedCard(id: string): void
  onMovePickedCard(id: string, x: number, y: number): void
  onResizePickedCard(id: string, rect: { x: number; y: number; w: number; h?: number }): void
  onBringPickedToFront(id: string): void
  onAddComposerRef(threadId: string, ref: MessageRef, point: { x: number; y: number }): void
  onDragStateChange(dragging: boolean): void
}

type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
const ALL_DIRS: ResizeDir[] = ['nw', 'ne', 'sw', 'se', 'n', 's', 'e', 'w']
const PANEL_DIRS: ResizeDir[] = ['e', 's', 'se']

/**
 * Which of these terminal cards are running. The terminal store notifies on every output chunk; the card only
 * re-renders when the running set changes.
 */
function useRunningTerminals(ids: string[]): Set<string> {
  const key = useSyncExternalStore(subscribeTerminals, () => ids.filter((id) => isTerminalRunning(id)).join('\n'))
  return useMemo(() => new Set(key ? key.split('\n') : []), [key])
}

/**
 * Determine drop intent while dragging a card:
 * 1. Near the right edge of any visible card (within magnetic dock band) → attach as subcard.
 * 2. Directly over a Thread card body → reference chip in that thread's chat composer.
 */
function findDropTarget(
  board: Board,
  cardEls: Map<string, HTMLDivElement>,
  clientX: number,
  clientY: number,
  excludeIds: Set<string>,
  dragged?: Card,
): DropIntent {
  // A side panel's tab row: the card goes in among the tabs (its own row reorders it).
  if (dragged) {
    const row = tabRowAt(clientX, clientY, dragged.id)
    if (row) {
      const parent = cardOf(board, row.parentId)
      const inOwnSubtree = row.parentId === dragged.id || descendantsOf(board, dragged.id).some((d) => d.id === row.parentId)
      const lockedElsewhere = dragged.lockedToParent && dragged.parentId !== row.parentId
      if (parent && !inOwnSubtree && !lockedElsewhere) return { kind: 'tab', targetId: row.parentId, targetTitle: parent.title, index: row.index, row: row.row }
      return null
    }
  }
  // Check the right-edge dock zone on every visible card first (subcards nest to any depth).
  let bestAttach: { id: string; title: string; dist: number } | null = null
  for (const c of board.cards) {
    if (c.archived || excludeIds.has(c.id)) continue
    const el = cardEls.get(c.id)
    if (!el || el.classList.contains('is-hidden-card')) continue
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) continue
    const inVert = clientY >= r.top - 16 && clientY <= r.bottom + 16
    const distRight = clientX - r.right
    // Magnetic dock band: slightly inside the right edge (-28px) out to +64px to the right.
    if (inVert && distRight >= -28 && distRight <= 64) {
      const d = Math.abs(distRight)
      if (!bestAttach || d < bestAttach.dist) {
        bestAttach = { id: c.id, title: c.title, dist: d }
      }
    }
  }
  if (bestAttach) {
    return { kind: 'attach', targetId: bestAttach.id, targetTitle: bestAttach.title }
  }

  // Content a card takes inside it (an image card into a doc or a Word document).
  if (dragged) {
    const hit = dropTargetAt(clientX, clientY, { kind: 'card', card: dragged }, { passThrough: excludeIds })
    if (hit) return { kind: 'insert', targetId: hit.cardId, targetTitle: cardOf(board, hit.cardId)?.title ?? '', label: hit.label, target: hit.target, el: hit.el }
  }

  // Otherwise check if dropped directly over a Thread card (for chat composer reference).
  const els = document.elementsFromPoint(clientX, clientY)
  for (const el of els) {
    const htmlEl = el as HTMLElement
    const cardEl = htmlEl.closest<HTMLElement>('[data-frame-id]')
    if (!cardEl) continue
    const targetId = cardEl.dataset.frameId!
    if (excludeIds.has(targetId)) continue
    const target = cardOf(board, targetId)
    if (target && !target.archived && isThreadCard(target)) {
      return { kind: 'reference', targetId, targetTitle: target.title }
    }
    return null
  }
  return null
}

// ─── Squared Selection Frame & Resize Handles (all corners + all sides) ──────

function CardResizeHandles({
  dirs,
  selected,
  onStart,
}: {
  dirs: ResizeDir[]
  selected: boolean
  onStart(dir: ResizeDir, e: React.PointerEvent): void
}) {
  return (
    <div className={`card-selection-frame${selected ? ' visible' : ''}`} aria-hidden="true">
      {dirs.map((dir) => (
        <div
          key={dir}
          className={`card-resize-handle dir-${dir} nodrag`}
          onPointerDown={(e) => {
            if (e.button !== 0) return
            e.preventDefault()
            e.stopPropagation()
            onStart(dir, e)
          }}
        />
      ))}
    </div>
  )
}

// ─── Side panel: tab row + "add subcard" menu ───────────────────────────────

type AttachOption = { key: string; label: string; icon: React.ReactNode; run(): void }

function attachOptions(card: Card, childrenCards: Card[], actions: FrameActions): AttachOption[] {
  const isBrowser = cardKind(card) === 'browser'
  const hasDevTools = childrenCards.some((k) => k.kind === 'devtools')
  return [
    { key: 'thread', label: 'Thread', icon: <MessageSquarePlus size={13} />, run: () => actions.addChildCard(card.id, 'thread') },
    { key: 'terminal', label: 'Terminal', icon: <Terminal size={13} />, run: () => actions.addChildCard(card.id, 'terminal', { title: 'Terminal' }) },
    { key: 'note', label: 'Note', icon: <FilePlus2 size={13} />, run: () => actions.addChildCard(card.id, 'doc', { title: 'Note' }) },
    ...(isBrowser && !hasDevTools
      ? [{ key: 'devtools', label: 'DevTools', icon: <Bug size={13} />, run: () => actions.toggleBrowserDevTools(card.id) }]
      : []),
  ]
}

/** A button that opens a small menu of subcards to attach to `card` (each opens in its side panel). */
function AttachMenuButton({
  card,
  childrenCards,
  actions,
  className,
  title,
  children,
}: {
  card: Card
  childrenCards: Card[]
  actions: FrameActions
  className: string
  title: string
  children: React.ReactNode
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('keydown', key)
    }
  }, [open])
  return (
    <span className="attach-menu-anchor" ref={ref}>
      <button
        type="button"
        className={className}
        aria-label={`${title} to ${card.title}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={title}
        onClick={(e) => {
          e.stopPropagation()
          setOpen((o) => !o)
        }}
      >
        {children}
      </button>
      {open && (
        <div className="attach-menu" role="menu" aria-label={`Attach to ${card.title}`}>
          {attachOptions(card, childrenCards, actions).map((o) => (
            <button
              key={o.key}
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation()
                setOpen(false)
                o.run()
              }}
            >
              {o.icon}
              <span>{o.label}</span>
            </button>
          ))}
        </div>
      )}
    </span>
  )
}

/**
 * The tab row on top of a card's side panel: one tab per subcard of `parent`. Click a tab to show it; drag a tab
 * out to put it on the board (or onto another card); + attaches a new subcard; × closes the panel.
 */
const PanelTabs = memo(function PanelTabs({
  parent,
  siblings,
  activeId,
  actions,
  onStartChildDrag,
}: {
  parent: Card
  siblings: Card[]
  activeId: string
  actions: FrameActions
  onStartChildDrag(child: Card, e: React.PointerEvent): void
}) {
  const terminalIds = useMemo(() => siblings.filter((k) => k.kind === 'terminal').map((k) => k.id), [siblings])
  const runningTerminals = useRunningTerminals(terminalIds)
  const listRef = useRef<HTMLDivElement>(null)
  // Keep the open tab in view when there are more tabs than fit.
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('.panel-tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeId])
  return (
    <div
      className="panel-tabs nodrag"
      data-tabs-parent={parent.id}
      role="tablist"
      aria-label={`${parent.title} subcards`}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => {
        // A vertical wheel over the tabs scrolls them sideways.
        if (listRef.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) listRef.current.scrollLeft += e.deltaY
      }}
    >
      <div className="panel-tab-list nowheel" ref={listRef}>
        {siblings.map((child) => {
          const isOpen = child.id === activeId
          const running = isRunning(child) || runningTerminals.has(child.id)
          const isFork = child.kind === 'thread' && Boolean(threadPropsOf(child).forkOf)
          return (
            <div key={child.id} data-tab-id={child.id} className={`panel-tab${isOpen ? ' active' : ''}${child.lockedToParent ? ' locked' : ''}`}>
              <button
                type="button"
                role="tab"
                aria-selected={isOpen}
                className="panel-tab-main"
                title={child.lockedToParent ? `${child.title} (stays with ${parent.title})` : `${child.title} — drag out to put it on the board`}
                onPointerDown={(e) => {
                  if (e.button !== 0) return
                  onStartChildDrag(child, e)
                }}
              >
                {isFork ? <GitBranch size={12} className="item-icon fork" /> : renderCardIcon(cardKind(child), 12)}
                <span className="panel-tab-label">{child.title}</span>
                {running && <span className="card-rail-live-dot" title="Running" />}
                {child.lockedToParent && <Lock size={10} className="panel-tab-lock" />}
              </button>
              <button
                type="button"
                className="iconbtn panel-tab-x"
                aria-label={`Remove ${child.title}`}
                title={child.kind === 'devtools' ? 'Close DevTools' : 'Delete subcard'}
                onClick={(e) => {
                  e.stopPropagation()
                  actions.deleteCard(child.id)
                }}
              >
                <X size={10} />
              </button>
            </div>
          )
        })}
      </div>
      <AttachMenuButton card={parent} childrenCards={siblings} actions={actions} className="iconbtn panel-tabs-btn" title="Attach">
        <Plus size={13} />
      </AttachMenuButton>
      <button
        type="button"
        className="iconbtn panel-tabs-btn"
        aria-label={`Close ${parent.title} side panel`}
        title="Close panel"
        onClick={(e) => {
          e.stopPropagation()
          actions.selectChild(parent.id, undefined)
        }}
      >
        <X size={13} />
      </button>
    </div>
  )
})

// ─── Single Unified Card Shell ───────────────────────────────────────────────

// Placement goes in as plain values (not the placement object): its x/y move through transforms, not renders, so
// dragging or resizing one card doesn't re-render the others.
type CardShellProps = {
  embedded?: Embedded
  board: Board
  card: Card
  codebasePath?: string
  width: number
  height?: number
  minHeight?: number
  zIndex: number
  visible: boolean
  selected: boolean
  active: boolean
  isPickedUp: boolean
  isSplitChild: boolean
  splitFlushBottom: boolean
  isDraggingSelf: boolean
  isCanvasDragging: boolean
  dropTargetKind: 'attach' | 'reference' | null
  showCode: boolean
  autoFocus: boolean
  initialRefs?: MessageRef[]
  onConsumedCardRefs(cardId: string): void
  agentControls: AgentControlProps
  actions: FrameActions
  registerEl(id: string, el: HTMLDivElement | null): void
  onMeasureHeight(id: string, h: number): void
  onSelect(id: string, additive?: boolean): void
  onOpen(id: string): void
  onToggleCode(id: string, show: boolean): void
  onContextMenu(id: string, x: number, y: number): void
  onStartHeaderDrag(card: Card, e: React.PointerEvent): void
  onStartResize(card: Card, dir: ResizeDir, e: React.PointerEvent): void
  onStartChildDrag(child: Card, e: React.PointerEvent): void
  onPickup(id: string): void
  onPlacePicked(id: string): void
  onReturnPicked(id: string): void
}

const CardShell = memo(function CardShell(props: CardShellProps) {
  const {
    board,
    card,
    codebasePath,
    width,
    height,
    minHeight,
    zIndex,
    visible,
    selected,
    active,
    isPickedUp,
    isSplitChild,
    splitFlushBottom,
    isDraggingSelf,
    isCanvasDragging,
    dropTargetKind,
    showCode,
    autoFocus,
    initialRefs,
    onConsumedCardRefs,
    agentControls,
    actions,
    registerEl,
    onMeasureHeight,
    onSelect,
    onOpen,
    onToggleCode,
    onContextMenu,
    onStartHeaderDrag,
    onStartResize,
    onStartChildDrag,
    onPickup,
    onPlacePicked,
    onReturnPicked,
  } = props

  const wrapRef = useRef<HTMLDivElement>(null)
  const [ask, setAsk] = useState<{ quote: string; x: number; y: number } | null>(null)
  const closeAsk = useCallback(() => setAsk(null), [])
  const consumeRefs = useCallback(() => onConsumedCardRefs(card.id), [onConsumedCardRefs, card.id])

  const kind = cardKind(card)
  const coreSpec = getCardCore(kind)
  const uiSpec = getCardUI(kind)
  const HeaderLeft = uiSpec?.HeaderLeft
  const HeaderActions = uiSpec?.HeaderActions
  const isThread = kind === 'thread'
  const isFork = isThread && Boolean(threadPropsOf(card).forkOf)
  const fileProp = (card.props as { file?: string } | undefined)?.file
  const codeExt = (kind === 'code' || kind === 'doc') && fileProp && !card.title.includes('.') ? extOf(fileProp).replace(/^\./, '').toUpperCase() : ''
  const isLocked = Boolean(card.lockedToParent)
  const icon = isFork ? <GitBranch size={13} className="item-icon fork" /> : renderCardIcon(kind, 13)
  const childrenCards = useMemo(() => childrenOf(board, card.id), [board, card.id])
  // Every card, subcards included, can have its own side panel of subcards (they nest to any depth).
  const hasOpenSplitChild = Boolean(card.activeChildId && childrenCards.some((k) => k.id === card.activeChildId))
  const siblings = useMemo(() => (isSplitChild && card.parentId ? childrenOf(board, card.parentId) : []), [board, card.parentId, isSplitChild])
  const panelParent = isSplitChild ? cardOf(board, card.parentId) : undefined

  const terminalIds = useMemo(
    () => [...(kind === 'terminal' ? [card.id] : []), ...childrenCards.filter((k) => k.kind === 'terminal').map((k) => k.id)],
    [kind, card.id, childrenCards],
  )
  const runningTerminals = useRunningTerminals(terminalIds)
  const activeReply = isThread && threadPropsOf(card).messages.find((m) => m.status === 'running')
  const selfBusy = activeReply || runningTerminals.has(card.id)
  const childBusy = hasRunningDescendant(board, card.id) || childrenCards.some((k) => runningTerminals.has(k.id))

  const setRef = useCallback(
    (el: HTMLDivElement | null) => {
      wrapRef.current = el
      registerEl(card.id, el)
    },
    [card.id, registerEl],
  )

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const report = () => {
      const h = el.offsetHeight
      if (h > 0) onMeasureHeight(card.id, h)
    }
    report()
    const ro = new ResizeObserver(report)
    ro.observe(el)
    return () => ro.disconnect()
  }, [card.id, onMeasureHeight])

  const forkSelection = useCallback((quote: string, messageId?: string) => {
    if (visible && quote.trim()) actions.fork(card.id, messageId, quote, true)
  }, [actions, card.id, visible])

  const submitAsk = (text: string) => {
    if (!ask) return
    const id = actions.addChildCard(card.id, 'thread')
    setAsk(null)
    if (id) actions.send(id, text, ask.quote)
  }

  const onOpenFork = useCallback(
    (forkId: string) => {
      const f = cardOf(board, forkId)
      if (!f) return
      if (f.parentId) actions.selectChild(f.parentId, forkId)
      onOpen(forkId)
    },
    [board, actions, onOpen],
  )

  return (
    <div
      ref={setRef}
      className={`card-stage-item${isPickedUp ? ' is-picked-up' : ''}${isSplitChild ? ' is-split-child' : ''}${!visible ? ' is-hidden-card' : ''}${isDraggingSelf ? ' is-dragging-self' : ''}`}
      data-stage-card={card.id}
      data-embedded={props.embedded?.hostId}
      style={{
        width,
        ...(height ? { height } : {}),
        zIndex,
        clipPath: props.embedded ? `inset(${props.embedded.clip.map(v => v + 'px').join(' ')})` : undefined,
        visibility: visible ? 'visible' : 'hidden',
        pointerEvents: visible ? 'auto' : 'none',
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        if (isPickedUp) onSelect(card.id, false)
        else onSelect(card.id, e.shiftKey || e.metaKey)
      }}
    >
      <div
        className={`rf-card${isThread ? ' rf-thread-card' : ' rf-artifact-card'} kind-${kind}${isFork ? ' is-fork' : ''}${selected ? ' selected' : ''}${active ? ' active' : ''}${height ? ' sized' : ''}${hasOpenSplitChild ? ' has-split-child' : ''}${hasOpenSplitChild && splitFlushBottom ? ' split-flush-bottom' : ''}${isSplitChild ? ' split-child-card' : ''}${isPickedUp ? ' picked-up-card' : ''}${dropTargetKind === 'reference' ? ' drop-ref-target' : ''}${dropTargetKind === 'attach' ? ' drop-attach-target' : ''}`}
        style={minHeight ? { minHeight } : undefined}
        aria-label={isFork ? `Fork: ${card.title}` : `${coreSpec.label}: ${card.title}`}
        data-frame-id={card.id}
        onContextMenuCapture={(e) => forkHighlightedText(e, forkSelection)}
        data-card-kind={kind}
        data-node-kind={isFork ? 'fork' : isThread ? 'thread' : 'artifact'}
        data-active={active ? 'true' : undefined}
        data-picked-up={isPickedUp ? 'true' : undefined}
      >
        {!props.embedded && (selected || isSplitChild) && (
          <CardResizeHandles
            dirs={isSplitChild ? PANEL_DIRS : ALL_DIRS}
            selected={selected}
            onStart={(dir, e) => onStartResize(card, dir, e)}
          />
        )}

        <div className="card-main-col" style={{ width }}>
          {isSplitChild && panelParent && siblings.length > 0 && (
            <PanelTabs parent={panelParent} siblings={siblings} activeId={card.id} actions={actions} onStartChildDrag={onStartChildDrag} />
          )}
          <header
            className={`rf-card-head${isLocked ? ' locked' : ' rf-drag-handle'}`}
            onPointerDown={(e) => {
              if (e.button !== 0 || isLocked) return
              if ((e.target as HTMLElement).closest('button, input, textarea, select, form, .nodrag')) return
              if (!props.embedded) onStartHeaderDrag(card, e)
            }}
            onDoubleClick={() => {
              if (!isPickedUp && !isSplitChild) onOpen(props.embedded?.hostId ?? card.id)
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              e.stopPropagation()
              onContextMenu(card.id, e.clientX, e.clientY)
            }}
          >
            {isSplitChild && !(active && HeaderLeft) ? (
              <span className="rf-card-title panel-head-spacer" aria-hidden="true" />
            ) : active && HeaderLeft ? (
              <HeaderLeft
                board={board}
                card={card}
                codebasePath={codebasePath}
                active={active}
                showCode={showCode}
                onToggleCode={onToggleCode}
                actions={actions}
              />
            ) : (
              <span className="rf-card-title">
                {icon}
                <span>{card.title}</span>
                {codeExt && <span className="card-ext-badge">{codeExt}</span>}
                {card.statusBadge?.label && (
                  <span className={`card-status-badge tone-${card.statusBadge.tone ?? 'neutral'}`}>
                    {card.statusBadge.label}
                  </span>
                )}
              </span>
            )}

            <span className="rf-card-head-actions nodrag">
              {selfBusy && (
                <span className="card-busy" role="status">
                  {kind === 'terminal' ? (
                    <>
                      <span className="terminal-live-dot" /> Running
                    </>
                  ) : (
                    <>
                      <Loader2 size={11} className="spin" />
                      {activeReply && (
                        <button
                          type="button"
                          className="linkish"
                          aria-label="Stop working"
                          // Selecting another thread inserts header actions and moves Stop before pointer-up.
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={() => actions.cancel(card.id, activeReply.id)}
                        >
                          Stop
                        </button>
                      )}
                    </>
                  )}
                </span>
              )}

              {active && HeaderActions && (
                <HeaderActions
                  board={board}
                  card={card}
                  codebasePath={codebasePath}
                  active={active}
                  showCode={showCode}
                  onToggleCode={onToggleCode}
                  actions={actions}
                />
              )}

              {childrenCards.length === 0 && (
                <AttachMenuButton
                  card={card}
                  childrenCards={childrenCards}
                  actions={actions}
                  className="iconbtn card-head-hover-action sidebar-toggle-btn"
                  title="Attach a subcard"
                >
                  <PanelRight size={13} />
                </AttachMenuButton>
              )}

              {!isLocked &&
                (isPickedUp ? (
                  <>
                    <button
                      type="button"
                      className="rf-pill-btn pickup-place-btn"
                      aria-label={`Place ${card.title} here`}
                      title="Place card onto the board at this spot"
                      onClick={(e) => {
                        e.stopPropagation()
                        onPlacePicked(card.id)
                      }}
                    >
                      <MapPin size={11} />
                      <span>Place</span>
                    </button>
                    <button
                      type="button"
                      className="iconbtn"
                      aria-label={`Return ${card.title}`}
                      title="Return to previous spot"
                      onClick={(e) => {
                        e.stopPropagation()
                        onReturnPicked(card.id)
                      }}
                    >
                      <Undo2 size={12} />
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="iconbtn card-head-hover-action"
                    aria-label={`Pick up ${card.title}`}
                    title="Pick up to viewport (pin while panning, then place anywhere)"
                    onClick={(e) => {
                      e.stopPropagation()
                      onPickup(card.id)
                    }}
                  >
                    <Pin size={12} />
                  </button>
                ))}

              {isSplitChild && card.parentId && !isLocked && (
                <button
                  type="button"
                  className="iconbtn card-head-hover-action"
                  aria-label={`Promote ${card.title} to board`}
                  title="Put on the board as its own card"
                  onClick={(e) => {
                    e.stopPropagation()
                    const parent = cardOf(board, card.parentId)
                    const spot = parent ? { x: parent.x + cardNodeWidth(parent) + 60, y: parent.y } : { x: 200, y: 200 }
                    actions.promoteCard(card.id, spot)
                  }}
                >
                  <ArrowUpRight size={13} />
                </button>
              )}

              {!isSplitChild && isThread && (
                <button
                  type="button"
                  className="iconbtn card-head-hover-action"
                  aria-label={`Archive ${card.title}`}
                  title="Archive (restore from Archived in project sidebar)"
                  onClick={(e) => {
                    e.stopPropagation()
                    actions.archiveCards([card.id])
                  }}
                >
                  <Archive size={13} />
                </button>
              )}

              {!isSplitChild && !isThread && (
                <button
                  type="button"
                  className="iconbtn card-head-hover-action"
                  aria-label={`Delete ${card.title}`}
                  title={coreSpec.deleteLabel.replace(/…$/, '')}
                  onClick={(e) => {
                    e.stopPropagation()
                    actions.deleteCard(card.id)
                  }}
                >
                  <Trash2 size={13} />
                </button>
              )}

              {!isPickedUp && !isSplitChild && (
                <button
                  type="button"
                  className="iconbtn card-head-hover-action"
                  aria-label={`Open ${card.title}`}
                  title="Zoom to fit"
                  onClick={(e) => {
                    e.stopPropagation()
                    onOpen(props.embedded?.hostId ?? card.id)
                  }}
                >
                  <Maximize2 size={13} />
                </button>
              )}

              {childrenCards.length > 0 && (
                <>
                  <span className="card-head-sep card-head-hover-action" aria-hidden="true" />
                  <button
                    type="button"
                    className={`iconbtn sidebar-toggle-btn has-subcards${hasOpenSplitChild ? ' on' : ''}`}
                    aria-pressed={hasOpenSplitChild}
                    aria-label={`Toggle side panel for ${card.title}`}
                    title={hasOpenSplitChild ? 'Close the side panel' : `Open the side panel (${childrenCards.length} subcard${childrenCards.length === 1 ? '' : 's'})`}
                    onClick={(e) => {
                      e.stopPropagation()
                      actions.toggleSidebar(card.id)
                    }}
                  >
                    {childrenCards.some((k) => k.kind === 'thread' && Boolean(threadPropsOf(k).forkOf)) ? (
                      <GitBranch size={12} />
                    ) : (
                      <Layers size={12} />
                    )}
                    <span className="sidebar-count">{childrenCards.length}</span>
                    {childBusy && !hasOpenSplitChild && <span className="sidebar-live-dot" />}
                  </button>
                </>
              )}

              <button
                type="button"
                className="iconbtn card-more-btn"
                aria-label={`More actions for ${card.title}`}
                title="Card actions"
                onClick={(e) => {
                  e.stopPropagation()
                  const r = e.currentTarget.getBoundingClientRect()
                  onContextMenu(card.id, r.left, r.bottom + 4)
                }}
              >
                <MoreHorizontal size={14} />
              </button>
            </span>
          </header>

          <CardBodyView
            board={board}
            card={card}
            codebasePath={codebasePath}
            active={active}
            isCanvasDragging={isCanvasDragging}
            showCode={showCode}
            autoFocus={autoFocus}
            initialRefs={initialRefs}
            onConsumedInitialRefs={consumeRefs}
            agentControls={agentControls}
            onCodeSaved={() => onToggleCode(card.id, false)}
            onForkSelection={forkSelection}
            onAsk={(quote, point) => setAsk({ quote, ...point })}
            onOpenFork={onOpenFork}
            actions={actions}
          />
        </div>

        {dropTargetKind === 'reference' && (
          <div className="card-drop-overlay" aria-hidden="true">
            <span>Drop to reference in chat</span>
          </div>
        )}

        {dropTargetKind === 'attach' && (
          <div className="card-dock-indicator" aria-hidden="true">
            <span>Attach as subcard</span>
          </div>
        )}

        {ask && (
          <CardQuestionPrompt
            x={ask.x}
            y={ask.y}
            quote={ask.quote}
            onSubmit={submitAsk}
            onClose={closeAsk}
          />
        )}
      </div>
    </div>
  )
})

// ─── Flat CardStage Container ────────────────────────────────────────────────

export function CardStage(props: CardStageProps) {
  const {
    board,
    codebasePath,
    viewportRef,
    registerViewportSync,
    measuredRef,
    selectedIds,
    soleSelected,
    autoFocusId,
    pendingRefsByCard,
    onConsumedCardRefs,
    pickedUp,
    codeIds,
    isCanvasDragging,
    agentControls,
    actions,
    screenToFlow,
    onSelectCard,
    onOpenCard,
    onToggleCode,
    onMoveCard,
    onResizeCard,
    onCardContextMenu,
    onPickupCard,
    onPlacePickedCard,
    onReturnPickedCard,
    onMovePickedCard,
    onResizePickedCard,
    onBringPickedToFront,
    onAddComposerRef,
    onDragStateChange,
  } = props

  const cardElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const ghostElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const [measuredHeights, setMeasuredHeights] = useState<Record<string, number>>({})
  const [dragPos, setDragPos] = useState<Record<string, { x: number; y: number }>>({})
  const [liveSize, setLiveSize] = useState<Record<string, { x?: number; y?: number; w?: number; h?: number }>>({})
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropIntent, setDropIntent] = useState<DropIntent>(null)
  const [childGhost, setChildGhost] = useState<{ title: string; kind: Card['kind']; x: number; y: number; hint: string } | null>(null)

  // Unified group z-order: clicking any card OR any of its attached subpanels raises the whole parent+subpanel group.
  const [groupZ, setGroupZ] = useState<Record<string, number>>({})
  const groupZSeqRef = useRef(1)
  const topGroupRef = useRef<string | null>(null)

  const boardRef = useRef(board)
  boardRef.current = board
  const pickedRef = useRef(pickedUp)
  pickedRef.current = pickedUp

  const liveCards = useMemo(() => board.cards.filter((c) => !c.archived), [board.cards])

  const raiseGroup = useCallback((cardId: string) => {
    const owner = cardElsRef.current.get(cardId)?.dataset.embedded
    const c = cardOf(boardRef.current, owner || cardId)
    if (!c) return
    const rootId = rootOfCard(boardRef.current, c).id
    // Every press inside a card lands here; the group already on top needs no re-render.
    if (topGroupRef.current === rootId) return
    topGroupRef.current = rootId
    const nextZ = ++groupZSeqRef.current
    setGroupZ((old) => ({ ...old, [rootId]: nextZ }))
  }, [])

  // Whenever selection changes, raise the selected card's root group cleanly.
  useEffect(() => {
    if (soleSelected) raiseGroup(soleSelected)
  }, [soleSelected, raiseGroup])

  const handleSelectCard = useCallback(
    (id: string, additive = false) => {
      raiseGroup(id)
      onSelectCard(id, additive)
    },
    [raiseGroup, onSelectCard],
  )

  // A drop into a card (a reply into a doc, a command into a terminal…) selects that card so you see it land.
  useEffect(() => {
    setDropSelect((id) => handleSelectCard(id, false))
    return () => setDropSelect(null)
  }, [handleSelectCard])

  /** Show a drag's intent: card outlines through state, the insert pill and the tab gap straight on the DOM. */
  const showIntent = useCallback((intent: DropIntent, draggedId: string) => {
    setDropIntent(intent)
    showDropHint(intent?.kind === 'insert' ? { el: intent.el, label: intent.label } : null)
    showTabGap(intent, draggedId)
  }, [])

  /** Let go: do what the intent says. False when there's no intent (the caller moves or detaches the card). */
  const applyIntent = useCallback(
    (intent: DropIntent, card: Card, at: { x: number; y: number }): boolean => {
      if (!intent) return false
      if (intent.kind === 'reference') onAddComposerRef(intent.targetId, cardRefOf(card), at)
      else if (intent.kind === 'attach') actions.attachCard(card.id, intent.targetId)
      else if (intent.kind === 'tab') {
        if (actions.moveTab) actions.moveTab(card.id, intent.targetId, intent.index)
        else actions.attachCard(card.id, intent.targetId)
      } else if (intent.kind === 'insert') void intent.target.drop({ kind: 'card', card }, at)
      return true
    },
    [actions, onAddComposerRef],
  )

  const registerEl = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) cardElsRef.current.set(id, el)
    else cardElsRef.current.delete(id)
  }, [])

  const onMeasureHeight = useCallback(
    (id: string, h: number) => {
      const prev = measuredRef.current[id]
      if (!prev || Math.abs(prev.height - h) > 1) {
        measuredRef.current[id] = { width: prev?.width ?? 640, height: h }
      }
      setMeasuredHeights((old) => (Math.abs((old[id] ?? 0) - h) > 1 ? { ...old, [id]: h } : old))
    },
    [measuredRef],
  )

  // Normalize groupZ into compact stacking indices (10..42) so canvas groups stay cleanly below drawings (50) and picked-up cards (70+).
  const normalizedGroupZ = useMemo(() => {
    const entries = Object.entries(groupZ).sort((a, b) => a[1] - b[1])
    const out: Record<string, number> = {}
    const maxSlots = 15
    const start = Math.max(0, entries.length - maxSlots)
    for (let i = start; i < entries.length; i++) {
      out[entries[i][0]] = 12 + (i - start) * 2
    }
    return out
  }, [groupZ])

  const [layouts, setLayouts] = useState<Map<HTMLIFrameElement, { hostId: string; slots: WidgetSlot[] }>>(new Map())
  const ensure = useRef(actions.ensureWidgetChildren)
  ensure.current = actions.ensureWidgetChildren
  const updateLayout = useCallback<React.ContextType<typeof WidgetLayout>>((frame, host, slots, children) => {
    const bound = cardOf(boardRef.current, host)?.props?.widgetCards
    if (children.some(child => !bound || !Object.hasOwn(bound, child.key))) ensure.current(host, children)
    setLayouts((old) => {
      if (!slots.length && !old.has(frame)) return old
      const next = new Map(old)
      if (slots.length) next.set(frame, { hostId: host, slots })
      else next.delete(frame)
      return next
    })
  }, [])
  const placements = useMemo<Record<string, CardPlacement>>(() => {
    const out: Record<string, CardPlacement> = {}
    const rootRect = (c: Card) => {
      const p = pickedUp[c.id]
      const live = liveSize[c.id]
      const drag = dragPos[c.id]
      const w = live?.w ?? (p ? p.w ?? Math.min(cardNodeWidth(c), 760) : cardNodeWidth(c))
      const h = live?.h ?? (p ? p.h ?? c.cardH : c.cardH)
      const x = drag?.x ?? live?.x ?? (p ? p.x : c.x)
      const y = drag?.y ?? live?.y ?? (p ? p.y : c.y)
      const baseZ = p ? 70 + p.z * 2 : normalizedGroupZ[c.id] ?? 10
      return { x, y, w, h, picked: Boolean(p), z: baseZ }
    }

    const byId = new Map(liveCards.map((c) => [c.id, c]))
    // A slot temporarily places the existing card. Never clone its editor or change its stored canvas position.
    const embeds = new Map<string, Embedded>()
    for (const { hostId, slots } of layouts.values()) {
      const host = byId.get(hostId)
      if (!host || codeIds.has(hostId)) continue
      const bindings = host.props?.widgetCards as Record<string, string> | undefined
      for (const slot of slots) {
        const id = slot.id || bindings?.[slot.key]
        const target = id && byId.get(id)
        if (!target || target.lockedToParent || embeds.has(target.id)) continue
        if (target.kind === 'html') continue
        // Follow both panel and embed parents to reject cyclic placements.
        let ancestor: Card | undefined = host
        while (ancestor && ancestor.id !== target.id) {
          ancestor = byId.get(embeds.get(ancestor.id)?.hostId ?? ancestor.parentId ?? '')
        }
        if (ancestor) continue
        if (!slot.id && target.parentId !== hostId) continue
        embeds.set(target.id, { ...slot, hostId })
      }
    }
    const treeZ = (c: Card) => normalizedGroupZ[rootOfCard(board, c).id] ?? 10
    const hidden = (w: number, h = 420): CardPlacement => ({ mode: 'hidden', x: -9999, y: -9999, w, h, zIndex: 1, visible: false })

    // Panels chain to any depth: a subcard rides on the right edge of its parent's placement (A | B | C), and is
    // hidden whenever its parent is hidden or shows another subcard. Every card in a tree shares the tree's z band.
    const place = (c: Card, depth = 0): CardPlacement => {
      const done = out[c.id]
      if (done) return done
      if (depth > 64) return (out[c.id] = hidden(cardNodeWidth(c, true)))
      if (pickedUp[c.id]) {
        const r = rootRect(c)
        return (out[c.id] = { mode: 'picked', x: r.x, y: r.y, w: r.w, h: r.h, zIndex: draggingId === c.id ? 95 : r.z, visible: true })
      }
      const slot = embeds.get(c.id)
      if (slot) {
        const pr = place(byId.get(slot.hostId)!, depth + 1)
        if (pr.embedded) {
          const [t, r, b, l] = pr.embedded.clip
          const edges = [t - slot.y, r + slot.x + slot.w - pr.w, b + slot.y + slot.h - (pr.h ?? 0), l - slot.x]
          slot.clip = slot.clip.map((v, i) => Math.max(v, edges[i]))
        }
        return (out[c.id] = {
          mode: pr.mode === 'picked' || pr.mode === 'child-picked' ? 'child-picked' : 'child-canvas',
          x: pr.x + slot.x, y: pr.y + slot.y, w: slot.w, h: slot.h,
          zIndex: pr.zIndex + 1, visible: pr.visible && slot.visible, embedded: slot,
        })
      }
      if (!c.parentId) {
        const r = rootRect(c)
        const baseZ = draggingId === c.id ? 90 : r.z + (selectedIds.has(c.id) ? 2 : 0)
        return (out[c.id] = { mode: 'canvas', x: r.x, y: r.y, w: r.w, h: r.h, zIndex: baseZ, visible: true })
      }
      const parent = byId.get(c.parentId)
      const childLive = liveSize[c.id]
      const childW = childLive?.w ?? cardNodeWidth(c, true)
      if (!parent) return (out[c.id] = hidden(childW))
      const pr = place(parent, depth + 1)
      const parentH = pr.h ?? measuredHeights[parent.id] ?? 480
      // A short parent must not squeeze a conversation down to a few lines. Let chat grow like a main thread.
      const childH = childLive?.h ?? c.cardH ?? (c.kind === 'thread' ? undefined : parentH)
      if (!pr.visible || parent.activeChildId !== c.id) return (out[c.id] = hidden(childW, childH))
      const childDrag = dragPos[c.id]
      const picked = pr.mode === 'picked' || pr.mode === 'child-picked'
      return (out[c.id] = {
        mode: picked ? 'child-picked' : 'child-canvas',
        x: childDrag ? childDrag.x : pr.x + pr.w - 1,
        y: childDrag ? childDrag.y : pr.y,
        w: childW,
        h: childH,
        minH: childH === undefined ? parentH : undefined,
        zIndex: draggingId === c.id ? 95 : pr.embedded ? pr.zIndex + 1 : picked ? pr.zIndex + (pr.mode === 'picked' ? 1 : 0) : treeZ(c) + (selectedIds.has(c.id) ? 2 : 1),
        visible: true,
      })
    }
    for (const c of liveCards) place(c)
    return out
  }, [layouts, codeIds, liveCards, board, pickedUp, liveSize, dragPos, draggingId, measuredHeights, normalizedGroupZ, selectedIds])

  const placementsRef = useRef(placements)
  placementsRef.current = placements

  useEffect(() => {
    for (const c of liveCards) {
      const pl = placements[c.id]
      if (!pl || pl.mode !== 'canvas') continue
      // Footprint of the whole open panel chain, for fit-to-view and overlap checks.
      let totalW = pl.w
      let h = pl.h ?? measuredHeights[c.id] ?? 420
      const seen = new Set([c.id])
      let cur: Card | undefined = c
      while (cur?.activeChildId && !seen.has(cur.activeChildId)) {
        const kid = cardOf(board, cur.activeChildId)
        if (!kid || kid.archived || pickedUp[kid.id] || kid.parentId !== cur.id) break
        seen.add(kid.id)
        totalW += placements[kid.id]?.w ?? cardNodeWidth(kid, true)
        h = Math.max(h, placements[kid.id]?.h ?? measuredHeights[kid.id] ?? 0)
        cur = kid
      }
      measuredRef.current[c.id] = { width: totalW, height: h }
    }
  }, [liveCards, placements, board, pickedUp, measuredHeights, measuredRef])

  const applyTransforms = useCallback((vp: Viewport) => {
    const pls = placementsRef.current
    for (const [id, pl] of Object.entries(pls)) {
      const el = cardElsRef.current.get(id)
      if (!el) continue
      if (!pl.visible) {
        el.style.transform = `translate3d(-12000px, -12000px, 0) scale(1)`
        continue
      }
      if (pl.mode === 'picked' || pl.mode === 'child-picked') {
        el.style.transform = `translate3d(${pl.x}px, ${pl.y}px, 0) scale(1)`
      } else {
        const sx = vp.x + pl.x * vp.zoom
        const sy = vp.y + pl.y * vp.zoom
        el.style.transform = `translate3d(${sx}px, ${sy}px, 0) scale(${vp.zoom})`
      }
    }
    for (const [id, el] of ghostElsRef.current.entries()) {
      const c = cardOf(boardRef.current, id)
      if (!c || c.parentId) continue
      const sx = vp.x + c.x * vp.zoom
      const sy = vp.y + c.y * vp.zoom
      el.style.transform = `translate3d(${sx}px, ${sy}px, 0) scale(${vp.zoom})`
    }
  }, [])

  useLayoutEffect(() => {
    applyTransforms(viewportRef.current)
  }, [placements, applyTransforms, viewportRef])

  useEffect(() => registerViewportSync(applyTransforms), [registerViewportSync, applyTransforms])

  // ─── Header Drag (Move / Dock-Next-To-Card / Drag-Into-Chat-Ref / Detach Panel) ─

  const onStartHeaderDrag = useCallback(
    (card: Card, e: React.PointerEvent) => {
      if (card.lockedToParent) return
      const isPicked = Boolean(pickedRef.current[card.id])
      const isChild = Boolean(card.parentId) && !isPicked
      if (isPicked) onBringPickedToFront(card.id)
      handleSelectCard(card.id, false)

      const startX = e.clientX
      const startY = e.clientY
      const startPl = placementsRef.current[card.id]
      if (!startPl) return
      const originX = startPl.x
      const originY = startPl.y
      const scale = startPl.mode === 'picked' || startPl.mode === 'child-picked' ? 1 : viewportRef.current.zoom
      let moved = false
      let currentIntent: DropIntent = null
      // A card can't be docked inside its own subtree; dropping onto its current parent changes nothing.
      const excludeIds = new Set([card.id, ...descendantsOf(boardRef.current, card.id).map((k) => k.id)])
      if (card.parentId) excludeIds.add(card.parentId)
      const spring = springOpener((id) => actions.toggleSidebar(id))

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX
        const dy = ev.clientY - startY
        if (!moved && Math.hypot(dx, dy) < 5) return
        if (!moved) {
          moved = true
          setDraggingId(card.id)
          onDragStateChange(true)
        }
        const nx = originX + dx / scale
        const ny = originY + dy / scale
        setDragPos((old) => ({ ...old, [card.id]: { x: nx, y: ny } }))

        const intent = findDropTarget(boardRef.current, cardElsRef.current, ev.clientX, ev.clientY, excludeIds, card)
        currentIntent = intent
        showIntent(intent, card.id)
        spring.at(ev.clientX, ev.clientY)
      }

      const onUp = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        spring.cancel()
        if (!moved) return
        setDraggingId(null)
        showIntent(null, card.id)
        onDragStateChange(false)
        setDragPos((old) => {
          const next = { ...old }
          delete next[card.id]
          return next
        })

        // A reference chip or an insert leaves the dragged card where it was (an image moved into a doc leaves the board
        // once it's in); attaching takes a picked-up card out of the picked layer first.
        if (isPicked && (currentIntent?.kind === 'attach' || currentIntent?.kind === 'tab')) onReturnPickedCard(card.id)
        if (applyIntent(currentIntent, card, { x: ev.clientX, y: ev.clientY })) return

        const dx = ev.clientX - startX
        const dy = ev.clientY - startY
        if (isChild) {
          // Dragging an attached panel away detaches and promotes it into its own standalone card.
          if (Math.hypot(dx, dy) > 20) {
            const pt = screenToFlow({ x: ev.clientX, y: ev.clientY })
            actions.promoteCard(card.id, { x: pt.x - startPl.w / 2, y: pt.y - 20 })
            handleSelectCard(card.id, false)
          }
          return
        }
        const nx = Math.round(originX + dx / scale)
        const ny = Math.round(originY + dy / scale)
        if (isPicked) onMovePickedCard(card.id, nx, ny)
        else onMoveCard(card.id, nx, ny)
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [actions, applyIntent, handleSelectCard, onBringPickedToFront, onDragStateChange, onMoveCard, onMovePickedCard, onReturnPickedCard, screenToFlow, showIntent, viewportRef],
  )

  // ─── Panel Tab Click (show subcard) & Drag-Out (detach/promote) ───

  const onStartChildDrag = useCallback(
    (child: Card, e: React.PointerEvent) => {
      const startX = e.clientX
      const startY = e.clientY
      let dragging = false
      let currentIntent: DropIntent = null
      const excludeIds = new Set([child.id, ...descendantsOf(boardRef.current, child.id).map((k) => k.id), ...(child.parentId ? [child.parentId] : [])])
      const spring = springOpener((id) => actions.toggleSidebar(id))

      const onMove = (ev: PointerEvent) => {
        if (child.lockedToParent) return
        if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 8) return
        if (!dragging) {
          dragging = true
          onDragStateChange(true)
        }
        const intent = findDropTarget(boardRef.current, cardElsRef.current, ev.clientX, ev.clientY, excludeIds, child)
        currentIntent = intent
        showIntent(intent, child.id)
        spring.at(ev.clientX, ev.clientY)
        setChildGhost({ title: child.title, kind: child.kind, x: ev.clientX, y: ev.clientY, hint: intentHint(intent) })
      }

      const onUp = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        spring.cancel()
        if (!dragging) {
          // A click on a tab shows that subcard (closing is the panel's × or the layers button).
          if (child.parentId) {
            const parent = cardOf(boardRef.current, child.parentId)
            if (parent?.activeChildId !== child.id) actions.selectChild(child.parentId, child.id)
            if (child.kind === 'thread') onOpenCard(child.id)
            else handleSelectCard(child.id, false)
          }
          return
        }
        onDragStateChange(false)
        showIntent(null, child.id)
        setChildGhost(null)

        if (applyIntent(currentIntent, child, { x: ev.clientX, y: ev.clientY })) return
        const pt = screenToFlow({ x: ev.clientX, y: ev.clientY })
        actions.promoteCard(child.id, { x: pt.x - cardNodeWidth(child) / 2, y: pt.y - 24 })
        handleSelectCard(child.id, false)
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [actions, applyIntent, handleSelectCard, onOpenCard, onDragStateChange, screenToFlow, showIntent],
  )

  // ─── Resize Handles (independent width + height on both main cards & attached panels) ─

  const onStartResize = useCallback(
    (card: Card, dir: ResizeDir, e: React.PointerEvent) => {
      const startPl = placementsRef.current[card.id]
      if (!startPl) return
      const isPicked = startPl.mode === 'picked' || startPl.mode === 'child-picked'
      const isSplitChild = startPl.mode === 'child-canvas' || startPl.mode === 'child-picked'
      const scale = isPicked ? 1 : viewportRef.current.zoom
      const startX = e.clientX
      const startY = e.clientY
      const el = cardElsRef.current.get(card.id)
      const startW = startPl.w
      const startH = startPl.h ?? el?.offsetHeight ?? 420
      const hadFixedH = Boolean(startPl.h)
      const origX = startPl.x
      const origY = startPl.y
      const minW = card.kind === 'thread' ? 320 : 260
      const minH = 200
      let lastRect: { x: number; y: number; w: number; h?: number } = { x: origX, y: origY, w: startW, ...(hadFixedH ? { h: startH } : {}) }

      onDragStateChange(true)

      const onMove = (ev: PointerEvent) => {
        const dx = (ev.clientX - startX) / scale
        const dy = (ev.clientY - startY) / scale
        let x = origX
        let y = origY
        let w = startW
        let h: number | undefined = hadFixedH ? startH : undefined

        if (dir.includes('e')) w = Math.max(minW, startW + dx)
        if (dir.includes('w')) {
          w = Math.max(minW, startW - dx)
          x = origX + (startW - w)
        }
        if (dir.includes('s')) h = Math.max(minH, startH + dy)
        if (dir.includes('n')) {
          h = Math.max(minH, startH - dy)
          y = origY + (startH - h)
        }

        lastRect = { x: Math.round(x), y: Math.round(y), w: Math.round(w), ...(h !== undefined ? { h: Math.round(h) } : {}) }
        setLiveSize((old) => ({ ...old, [card.id]: lastRect }))
      }

      const onUp = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        onDragStateChange(false)
        setLiveSize((old) => {
          const next = { ...old }
          delete next[card.id]
          return next
        })
        if (isSplitChild) {
          onResizeCard(card.id, { w: lastRect.w, ...(lastRect.h !== undefined ? { h: lastRect.h } : {}) })
        } else if (isPicked) {
          onResizePickedCard(card.id, lastRect)
        } else {
          onResizeCard(card.id, lastRect)
        }
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [onDragStateChange, onResizeCard, onResizePickedCard, viewportRef],
  )

  const handlePickup = useCallback(
    (id: string) => {
      const c = cardOf(boardRef.current, id)
      if (!c || c.lockedToParent) return
      const el = cardElsRef.current.get(id)
      const rect = el?.getBoundingClientRect()
      const canvasRect = el?.closest('.canvas')?.getBoundingClientRect()
      if (rect && canvasRect) {
        onPickupCard(id, {
          x: rect.left - canvasRect.left,
          y: rect.top - canvasRect.top,
          w: placementsRef.current[id]?.w ?? rect.width,
          h: placementsRef.current[id]?.h ?? rect.height,
        })
      } else {
        onPickupCard(id)
      }
    },
    [onPickupCard],
  )

  return (
    <>
      {Object.keys(pickedUp).map((id) => {
        const c = cardOf(board, id)
        if (!c || c.archived || c.parentId) return null
        const w = cardNodeWidth(c)
        const h = c.cardH ?? measuredHeights[c.id] ?? 260
        return (
          <div
            key={`ghost:${id}`}
            ref={(el) => {
              if (el) ghostElsRef.current.set(id, el)
              else ghostElsRef.current.delete(id)
            }}
            className="card-pickup-ghost"
            style={{ width: w, height: h }}
            onClick={() => onReturnPickedCard(id)}
            title="Click to return picked-up card here"
          >
            <Pin size={14} />
            <span>{c.title} — picked up</span>
          </div>
        )
      })}

      <WidgetLayout.Provider value={updateLayout}>
      <div className="card-stage">
        {liveCards.map((card) => {
          const pl = placements[card.id]
          const isPicked = Boolean(pickedUp[card.id])
          const isSplitChild = Boolean(card.parentId) && !isPicked && !pl.embedded
          const openChild = card.activeChildId ? cardOf(board, card.activeChildId) : undefined
          const openChildPl = openChild && !openChild.archived && !pickedUp[openChild.id] ? placements[openChild.id] : undefined
          const selfH = pl.h ?? measuredHeights[card.id]
          const childH = openChildPl ? (openChildPl.h ?? measuredHeights[openChild!.id]) : undefined
          const splitFlushBottom = Boolean(openChildPl && selfH && childH && Math.abs(childH - selfH) <= 6)
          const dropTargetKind =
            dropIntent?.targetId === card.id && (dropIntent.kind === 'attach' || dropIntent.kind === 'reference') ? dropIntent.kind : null
          return (
            <CardShell
              key={card.id}
              board={board}
              card={card}
              codebasePath={codebasePath}
              embedded={pl.embedded}
              width={pl.w}
              height={pl.h}
              minHeight={pl.minH}
              zIndex={pl.zIndex}
              visible={pl.visible}
              selected={selectedIds.has(card.id)}
              active={soleSelected === card.id}
              isPickedUp={isPicked}
              isSplitChild={isSplitChild}
              splitFlushBottom={splitFlushBottom}
              isDraggingSelf={draggingId === card.id}
              isCanvasDragging={isCanvasDragging}
              dropTargetKind={dropTargetKind}
              showCode={codeIds.has(card.id)}
              autoFocus={autoFocusId === card.id}
              initialRefs={pendingRefsByCard[card.id]}
              onConsumedCardRefs={onConsumedCardRefs}
              agentControls={agentControls}
              actions={actions}
              registerEl={registerEl}
              onMeasureHeight={onMeasureHeight}
              onSelect={handleSelectCard}
              onOpen={onOpenCard}
              onToggleCode={onToggleCode}
              onContextMenu={onCardContextMenu}
              onStartHeaderDrag={onStartHeaderDrag}
              onStartResize={onStartResize}
              onStartChildDrag={onStartChildDrag}
              onPickup={handlePickup}
              onPlacePicked={onPlacePickedCard}
              onReturnPicked={onReturnPickedCard}
            />
          )
        })}
      </div>

      </WidgetLayout.Provider>

      {childGhost &&
        createPortal(
          <div className="child-drag-ghost" style={{ left: childGhost.x + 12, top: childGhost.y - 14 }}>
            {renderCardIcon(childGhost.kind, 13)}
            <span className="child-drag-ghost-title">{childGhost.title}</span>
            <span className="child-drag-ghost-hint">{childGhost.hint}</span>
          </div>,
          document.body,
        )}
    </>
  )
}
