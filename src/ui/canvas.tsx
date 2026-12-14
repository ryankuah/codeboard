// The board: one infinite canvas (React Flow for pan/zoom + drawings) paired with a flat zero-unmount
// CardStage holding unified cards (threads, docs, HTML elements, browsers, terminals, media).
// No relationship lines/edges on the board: cards are standalone, reference each other via drag-into-thread
// sidebars, host child items in toggleable attached split panes, and can be picked up to the viewport.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Background,
  BackgroundVariant,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  useOnViewportChange,
  useReactFlow,
  ViewportPortal,
} from '@xyflow/react'
import type { Edge, OnBeforeDelete, OnNodesChange, Viewport } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import {
  ArrowUpRight,
  Circle,
  Eraser,
  FilePlus2,
  FolderOpen,
  Hand,
  Layers,
  MessageSquarePlus,
  MousePointer2,
  Pencil,
  Square,
  Trash2,
  Undo2,
  X,
} from 'lucide-react'
import { annotationsHidden, annotationsOf, fromImageSpace, projectRelative, toImageSpace } from '../core/images'
import type { Rect } from '../core/images'
import type { Board, CardKind, DrawingShape, MessageRef } from '../core/model'
import { AddCardMenu } from './add-card-menu'
import type { AddCardMenuState } from './add-card-menu'
import { cardNodeWidth, cardOf, rootCards, rootOfCard, threadCards } from '../core/model'
import { DrawingNode } from './board-nodes'
import type { CardRect, CodeboardNode } from './board-nodes'
import { boardStore } from './bridge'
import { dropIntoComposer } from './drop-targets'
import { cardRefOf } from './card-ref'
import { CardStage } from './card-stage'
import type { PickedUpState } from './card-stage'
import { CODEBOARD_DRAG_MIME } from './chat'
import type { DragTurnPayload } from './chat'
import type { AgentControlProps } from './connections'
import type { Bounds } from './drawing-export'
import { arrowHead, drawingPad, exportDrawingsPng, pointInShape, shapeBounds, smoothPath, TEXT_LINE, TEXT_SIZE, textBox, transformShape } from './drawing-export'
import { editAnnotationText, setLiveAnnotation } from './image-annotations'
import type { FrameActions } from './frames'


/** Wheel events further apart than this (ms) start a new gesture; trackpad momentum events come every ~16ms. */
const WHEEL_GESTURE_GAP = 180

type ElectronWebviewLike = HTMLElement & { sendInputEvent?(event: Record<string, unknown>): void }

// Card bodies that handle wheel events themselves, including the two kinds of embedded page.
const CUSTOM_WHEEL = '.xterm, .sheet-grid, .device-stream'
const CARD_SCROLLER = '.chat-scroll, .rf-doc-preview, .cm-scroller, .pdf-pages, .pptx-viewer, .docx-page, .slides-fallback'
const EMBED = 'webview, iframe.el-iframe'

function scrollable(el: Element) {
  const style = getComputedStyle(el)
  return (el.scrollHeight > el.clientHeight && /auto|scroll/.test(style.overflowY)) ||
    (el.scrollWidth > el.clientWidth && /auto|scroll/.test(style.overflowX))
}

/** Prefer the pane under the pointer. Card chrome and empty margins use the card's main scroller. */
function cardWheelTarget(t: Element): HTMLElement | null {
  const card = t.closest<HTMLElement>('.rf-card')
  if (!card) return null
  for (let el: Element | null = t; el && el !== card; el = el.parentElement) {
    if (el instanceof HTMLElement && (el.matches(CUSTOM_WHEEL) || scrollable(el))) return el
  }
  const body = card.querySelector<HTMLElement>(CARD_SCROLLER)
  if (body && scrollable(body)) return body
  const host = card.closest<HTMLElement>('[data-embedded]')?.dataset.embedded
  if (host) return document.querySelector<HTMLElement>(`[data-stage-card="${CSS.escape(host)}"] :is(.rf-html-preview iframe, .chat-scroll)`)
  return card.querySelector<HTMLElement>(EMBED + ', ' + CUSTOM_WHEEL) ??
    (card.closest('.is-picked-up') ? card : null)
}

/** Coordinates in the embedded page, including when scrolling over the card's header. */
function localPoint(el: HTMLElement, e: WheelEvent) {
  const r = el.getBoundingClientRect()
  if (e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom) {
    return { x: Math.floor(el.offsetWidth / 2), y: Math.floor(el.offsetHeight / 2) }
  }
  const scale = el.offsetWidth ? r.width / el.offsetWidth : 1
  return {
    x: Math.round((e.clientX - r.left) / scale),
    y: Math.round((e.clientY - r.top) / scale),
  }
}

function forwardWheel(target: HTMLElement, point: { x: number; y: number }, e: WheelEvent) {
  const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? target.clientHeight : 1
  const dx = e.deltaX * unit
  const dy = e.deltaY * unit
  if (target.matches('webview')) {
    try {
      // Electron's input deltas have the opposite sign to DOM wheel events.
      ;(target as ElectronWebviewLike).sendInputEvent?.({
        type: 'mouseWheel', ...point, deltaX: -dx, deltaY: -dy,
        hasPreciseScrollingDeltas: e.deltaMode === 0, canScroll: true,
      })
    } catch {
      /* webview not attached yet */
    }
  } else if (target instanceof HTMLIFrameElement) {
    target.contentWindow?.postMessage({ codeboardWheel: { ...point, dx, dy } }, '*')
  } else if (target.matches('.panel-tab-list')) {
    target.scrollLeft += dx || dy
  } else if (target.matches('.sheet-grid, .xterm')) {
    const inner = target.querySelector('.xterm-screen, canvas') ?? target
    const rect = inner.getBoundingClientRect()
    inner.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, deltaX: dx, deltaY: dy,
      clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
    }))
  } else {
    target.scrollBy(dx, dy)
  }
}

export type Tool = 'select' | 'pan' | 'freehand' | 'rect' | 'ellipse' | 'arrow' | 'text' | 'eraser'

/**
 * A request to bring a card into view and select it. `zoom: 'fit'` zooms the board onto it;
 * `'gentle'` only zooms when the card would be too small to read or is off screen.
 */
export type FocusState = { id: string; initialRefs?: MessageRef[]; zoom?: 'fit' | 'gentle'; seq?: number }

const MIN_ZOOM = 0.12
const MAX_ZOOM = 2.2
const DEFAULT_VIEWPORT: Viewport = { x: 80, y: 80, zoom: 0.85 }
const GAP_X = 72
const COLORS = ['#eceef2', '#f2ab74', '#6cb8f0', '#7fb685', '#e5736b', '#c89bf2']
const WIDTHS = [4, 8, 14]
const TOOL_KEYS: Record<string, Tool> = { v: 'select', '1': 'select', h: 'pan', p: 'freehand', x: 'freehand', r: 'rect', o: 'ellipse', a: 'arrow', t: 'text', e: 'eraser' }
const EMPTY_EDGES: Edge[] = []

const nodeTypes = {
  drawingNode: DrawingNode,
}

const vpKey = (id: string) => `codeboard.rf.viewport.v1.${id}`
function loadViewport(id: string): Viewport {
  try {
    const v = JSON.parse(localStorage.getItem(vpKey(id)) || 'null')
    if (v && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.zoom)) return v
  } catch {
    /* ignore */
  }
  return DEFAULT_VIEWPORT
}

const newDrawingId = () => `d_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`

function isTyping(el: EventTarget | null): boolean {
  const t = el as HTMLElement | null
  return Boolean(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable))
}

function readFiles(files: File[]): Promise<{ dataUrl?: string; filePath?: string; filename: string }[]> {
  return Promise.all(
    files.map(
      (file) =>
        new Promise<{ dataUrl?: string; filePath?: string; filename: string }>((resolve) => {
          const p = boardStore.pathForFile(file)
          if (p) return resolve({ filePath: p, filename: file.name || 'pasted-media' })
          const reader = new FileReader()
          reader.onload = () => resolve({ dataUrl: String(reader.result || ''), filename: file.name || 'pasted.png' })
          // An unreadable file resolves empty (the import skips it) rather than holding up the others.
          reader.onerror = () => resolve({ filename: file.name || 'pasted.png' })
          reader.readAsDataURL(file)
        }),
    ),
  )
}

export type CanvasProps = {
  board: Board
  codebasePath?: string
  focus: FocusState | null
  actions: FrameActions
  agentControls: AgentControlProps
  /** A menu or dialog is open, so board shortcuts stay off. */
  keysBlocked: boolean
  unfocus(): void
  onConsumedInitialRefs(): void
  move(id: string, x: number, y: number): void
  resizeCard(id: string, rect: CardRect): void
  frameMenu(id: string, x: number, y: number): void
  addDrawing(shape: Omit<DrawingShape, 'createdAt'>): void
  updateDrawing(id: string, patch: Partial<Omit<DrawingShape, 'id' | 'createdAt'>>): void
  moveDrawings(ids: string[], dx: number, dy: number): void
  removeDrawings(ids: string[]): void
  undoDrawing(): void
  importMediaData(files: { dataUrl?: string; filePath?: string; filename: string }[], at: { x: number; y: number }): Promise<void>
  addBrowserAt(at: { x: number; y: number }, url?: string): void
  /** Create a card of any registered kind at a board point (from the right-click add menu). */
  addCardAt(kind: CardKind, at: { x: number; y: number }): void
  /** Resolves once the card exists (images in the dropped reply are located first). */
  createCardFromChatDrop(content: string, at: { x: number; y: number }): Promise<string | undefined>
  /** Open files (absolute paths) as file-backed cards at a board point. */
  openFilesAt(paths: string[], at: { x: number; y: number }): void
  /** Right-click menu "Open file…": native dialog, then open what was picked at `at`. */
  openFileDialog(at: { x: number; y: number }): void
  startThreadWithRefs(refs: MessageRef[], at: { x: number; y: number }): void
  addRefsToThread(threadId: string, refs: MessageRef[]): void
  saveDrawingSnapshot(dataUrl: string): Promise<string | undefined>
}

function BoardFlow(props: CanvasProps) {
  const { board, codebasePath, focus, actions } = props
  const rf = useReactFlow<CodeboardNode, Edge>()
  const wrapRef = useRef<HTMLDivElement>(null)

  // The viewport lives in React Flow and this ref, not in React state: panning and zooming never re-render the board.
  const [initialViewport] = useState(() => loadViewport(board.projectId))
  const viewportRef = useRef<Viewport>(initialViewport)

  const vpListenersRef = useRef<Set<(vp: Viewport) => void>>(new Set())
  const registerViewportSync = useCallback((fn: (vp: Viewport) => void) => {
    vpListenersRef.current.add(fn)
    fn(viewportRef.current)
    return () => {
      vpListenersRef.current.delete(fn)
    }
  }, [])

  // Subscribe synchronously to React Flow's viewport changes so CardStage moves in lockstep with zero frame lag.
  const syncViewport = useCallback((vp: Viewport) => {
    viewportRef.current = vp
    for (const fn of vpListenersRef.current) fn(vp)
  }, [])
  // A move ends (React Flow debounces wheel and programmatic moves by 150ms): remember where the board was left.
  // The end event carries the viewport from when its timer was set, which can be older than the board's current
  // one, so read the live viewport; syncing the stale one snapped the cards back for a frame (the "flash").
  const projectId = board.projectId
  const endViewport = useCallback(
    (_staleVp: Viewport) => {
      const vp = rf.getViewport()
      syncViewport(vp)
      try {
        localStorage.setItem(vpKey(projectId), JSON.stringify(vp))
      } catch {
        /* ignore */
      }
    },
    [rf, syncViewport, projectId],
  )
  useOnViewportChange({
    onStart: syncViewport,
    onChange: syncViewport,
    onEnd: endViewport,
  })

  const [dragPositions, setDragPositions] = useState<Record<string, { x: number; y: number }>>({})
  const [measuredDrawings, setMeasuredDrawings] = useState<Record<string, { width: number; height: number }>>({})
  const [liveDrawingSize, setLiveDrawingSize] = useState<Record<string, { width: number; height: number }>>({})
  const cardMeasuredRef = useRef<Record<string, { width: number; height: number }>>({})

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [codeIds, setCodeIds] = useState<Set<string>>(() => new Set())
  const [pickedUp, setPickedUp] = useState<Record<string, PickedUpState>>({})
  const [addMenu, setAddMenu] = useState<AddCardMenuState | null>(null)
  const closeAddMenu = useCallback(() => setAddMenu(null), [])
  const [pendingRefsByCard, setPendingRefsByCard] = useState<Record<string, MessageRef[]>>({})
  const pickedZRef = useRef(1)
  const [autoFocusId, setAutoFocusId] = useState<string | null>(null)
  const [editingTextId, setEditingTextId] = useState<string | null>(null)
  const [isDraggingCanvas, setIsDraggingCanvas] = useState(false)
  const [tool, setTool] = useState<Tool>('select')
  const [color, setColor] = useState(COLORS[1])
  const [strokeWidth, setStrokeWidth] = useState(WIDTHS[1])
  const [liveShape, setLiveShape] = useState<Omit<DrawingShape, 'id' | 'createdAt'> | null>(null)
  const [refMenuOpen, setRefMenuOpen] = useState(false)
  const [dropActive, setDropActive] = useState(false)

  const boardRef = useRef(board)
  boardRef.current = board
  const focusRef = useRef(focus)
  focusRef.current = focus
  const propsRef = useRef(props)
  propsRef.current = props
  const editingRef = useRef(editingTextId)
  editingRef.current = editingTextId
  const pickedUpRef = useRef(pickedUp)
  pickedUpRef.current = pickedUp
  const savedViewport = useRef<Viewport | null>(null)

  const isDrawingTool = tool !== 'pan' && tool !== 'select'
  const soleSelected = selectedIds.size === 1 ? [...selectedIds][0] : null
  const soleSelectedRef = useRef(soleSelected)
  soleSelectedRef.current = soleSelected

  // Clear picked-up cards that were deleted or archived.
  useEffect(() => {
    setPickedUp((old) => {
      const entries = Object.entries(old).filter(([id]) => {
        const c = cardOf(board, id)
        return Boolean(c && !c.archived)
      })
      return entries.length === Object.keys(old).length ? old : Object.fromEntries(entries)
    })
  }, [board])

  // Focusing an input inside a card can scroll React Flow's container; keep it pinned.
  useEffect(() => {
    const wrap = wrapRef.current
    const flow = wrap?.querySelector<HTMLElement>('.react-flow')
    const pin = (e: Event) => {
      const el = e.target as HTMLElement
      if (el === wrap || el === flow || el.classList?.contains('react-flow__renderer') || el.classList?.contains('react-flow__viewport')) {
        if (el.scrollTop || el.scrollLeft) {
          el.scrollTop = 0
          el.scrollLeft = 0
        }
      }
    }
    wrap?.addEventListener('scroll', pin, true)
    return () => wrap?.removeEventListener('scroll', pin, true)
  }, [])

  // Wheel handling: one path for the whole board; React Flow never sees board wheel events. A gesture (a run of wheel
  // events with no pause longer than WHEEL_GESTURE_GAP, trackpad momentum included) keeps the target it started on:
  // - Pinch / Cmd+wheel anywhere zooms the board around the pointer.
  // - Started on empty board: pans the board for the whole gesture, even as cards slide in under the pointer.
  // - Started anywhere on a scrollable card, selected or not (chat, editor, terminal, browser…):
  //   scrolls that for the whole gesture and never pans the board. Over a card with nothing to scroll, it pans.
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    let gesture: { target: HTMLElement | null; point: { x: number; y: number }; last: number } | undefined
    let forwarding = false
    const onWheel = (e: WheelEvent) => {
      if (forwarding) return
      const t = e.target as Element | null
      // Toolbars and menus over the board keep their own behaviour.
      if (!t?.closest('.react-flow, .card-stage')) return
      if (e.ctrlKey || e.metaKey) {
        gesture = undefined
        e.preventDefault()
        e.stopPropagation()
        const r = wrap.getBoundingClientRect()
        const vp = rf.getViewport()
        const factor = Math.pow(2, -e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.01))
        const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, vp.zoom * factor))
        const px = e.clientX - r.left
        const py = e.clientY - r.top
        const next = { zoom, x: px - ((px - vp.x) * zoom) / vp.zoom, y: py - ((py - vp.y) * zoom) / vp.zoom }
        void rf.setViewport(next)
        return
      }
      const now = performance.now()
      if (!gesture || now - gesture.last > WHEEL_GESTURE_GAP) {
        const target = cardWheelTarget(t)
        const point = target && target.matches(EMBED) ? localPoint(target, e) : { x: 0, y: 0 }
        gesture = { target, point, last: now }
      }
      gesture.last = now
      const { target, point } = gesture
      if (target) {
        // Keep native scrolling in the original pane. Crossing a boundary must not scroll a second card.
        if (target.contains(t) && !target.matches(EMBED)) return
        e.preventDefault()
        e.stopPropagation()
        if (!target.isConnected) return
        forwarding = true
        try {
          forwardWheel(target, point, e)
        } finally {
          forwarding = false
        }
        return
      }
      e.preventDefault()
      e.stopPropagation()
      const scale = e.deltaMode === 1 ? 20 : 1
      const vp = rf.getViewport()
      void rf.setViewport({ x: vp.x - e.deltaX * scale, y: vp.y - e.deltaY * scale, zoom: vp.zoom })
    }
    wrap.addEventListener('wheel', onWheel, { passive: false, capture: true })
    return () => wrap.removeEventListener('wheel', onWheel, { capture: true })
  }, [rf])

  // ─── Zoom & Focus ────────────────────────────────────────────────────────

  const zoomToCard = useCallback(
    (cardId: string, mode: 'fit' | 'gentle') => {
      const b = boardRef.current
      const c = cardOf(b, cardId)
      if (!c || c.archived || pickedUpRef.current[cardId]) return
      const root = c.parentId ? rootOfCard(b, c) : c
      const wrap = wrapRef.current
      if (!wrap) return
      const m = cardMeasuredRef.current[root.id]
      const w = m?.width ?? cardNodeWidth(root) + (root.activeChildId ? 460 : 0)
      const h = m?.height ?? root.cardH ?? 480
      const bounds = { x: root.x, y: root.y, width: w, height: h }
      const r = wrap.getBoundingClientRect()
      const pad = 36
      const vp = rf.getViewport()
      const sx = vp.x + bounds.x * vp.zoom
      const sy = vp.y + bounds.y * vp.zoom
      const inView = sx >= 0 && sy >= 0 && sx + bounds.width * vp.zoom <= r.width && sy + Math.min(bounds.height, 420) * vp.zoom <= r.height
      if (mode === 'gentle' && inView && vp.zoom >= 0.7) return
      const widthZoom = Math.min(1, (r.width - pad * 2) / bounds.width)
      let zoom = Math.min(widthZoom, (r.height - pad * 2) / bounds.height)
      let y = (r.height - bounds.height * zoom) / 2 - bounds.y * zoom
      if (zoom < widthZoom * 0.8) {
        zoom = widthZoom
        y = pad - bounds.y * zoom
      }
      zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom))
      const x = (r.width - bounds.width * zoom) / 2 - bounds.x * zoom
      const next = { x, y, zoom }
      void rf.setViewport(next, { duration: 240 })
    },
    [rf],
  )

  // Board camera for scripted recordings (scripts/demo) and tests: frame cards or set the viewport, with animation.
  useEffect(() => {
    type Opts = { padding?: number; duration?: number; maxZoom?: number; top?: number; bottom?: number }
    const cam = {
      get: () => rf.getViewport(),
      set: (vp: Viewport, duration = 0) => void rf.setViewport(vp, { duration }),
      /** Frame the given cards (with their open panels); all cards when ids is empty. */
      fit: (ids: string[] = [], opts: Opts = {}) => {
        const wrap = wrapRef.current
        if (!wrap) return
        const r = wrap.getBoundingClientRect()
        const sel = ids.length ? ids.map((id) => `.card-stage-item[data-stage-card="${id}"]`).join(',') : '.card-stage-item'
        const els = [...document.querySelectorAll<HTMLElement>(sel)]
        // Include each card's open panel chain, so a thread with its attached panel is framed whole.
        for (const id of ids) {
          let cur = cardOf(boardRef.current, id)
          for (let guard = 0; cur?.activeChildId && guard < 16; guard++) {
            const kid = document.querySelector<HTMLElement>(`.card-stage-item[data-stage-card="${cur.activeChildId}"]`)
            if (kid && !kid.classList.contains('is-hidden-card')) els.push(kid)
            cur = cardOf(boardRef.current, cur.activeChildId)
          }
        }
        const vp = rf.getViewport()
        let b: { x1: number; y1: number; x2: number; y2: number } | null = null
        for (const el of els) {
          if (el.classList.contains('is-hidden-card')) continue
          const q = el.getBoundingClientRect()
          if (!q.width || !q.height) continue
          const box = { x1: (q.left - r.left - vp.x) / vp.zoom, y1: (q.top - r.top - vp.y) / vp.zoom, x2: (q.right - r.left - vp.x) / vp.zoom, y2: (q.bottom - r.top - vp.y) / vp.zoom }
          b = b ? { x1: Math.min(b.x1, box.x1), y1: Math.min(b.y1, box.y1), x2: Math.max(b.x2, box.x2), y2: Math.max(b.y2, box.y2) } : box
        }
        if (!b) return
        const pad = opts.padding ?? 48
        const topPad = opts.top ?? pad
        const bottomPad = opts.bottom ?? 76
        const availH = Math.max(120, r.height - topPad - bottomPad)
        const zoom = Math.max(MIN_ZOOM, Math.min(opts.maxZoom ?? 1, (r.width - pad * 2) / (b.x2 - b.x1), availH / (b.y2 - b.y1)))
        const x = r.width / 2 - ((b.x1 + b.x2) / 2) * zoom
        const y = opts.top !== undefined ? opts.top - b.y1 * zoom : topPad + availH / 2 - ((b.y1 + b.y2) / 2) * zoom
        cam.set({ x, y, zoom }, opts.duration ?? 0)
      },
    }
    ;(window as unknown as { __codeboardCamera?: typeof cam }).__codeboardCamera = cam
    return () => {
      delete (window as unknown as { __codeboardCamera?: typeof cam }).__codeboardCamera
    }
  }, [rf])

  // Focus requests from the sidebar, ref pills, or new-card actions. Runs once per request: App passes a fresh
  // `actions` on every render, so it's read through propsRef (otherwise every board change re-zoomed onto the card
  // and reset the selection).
  useEffect(() => {
    if (!focus) return
    const c = cardOf(boardRef.current, focus.id)
    if (!c) return
    // Open every panel down the chain to a nested card (root | … | parent | card).
    for (let cur = c, guard = 0; cur.parentId && guard < 64; guard++) {
      const parent = cardOf(boardRef.current, cur.parentId)
      if (!parent) break
      if (parent.activeChildId !== cur.id) propsRef.current.actions.selectChild(parent.id, cur.id)
      cur = parent
    }
    const mode = focus.zoom ?? 'fit'
    if (mode === 'fit' && !savedViewport.current) savedViewport.current = rf.getViewport()
    setSelectedIds(new Set([c.id]))
    setAutoFocusId(c.id)
    // Wait a frame for the panels just opened; leaving focus (Escape, a pane click) before then cancels the zoom.
    const raf = requestAnimationFrame(() => zoomToCard(c.id, mode))
    return () => cancelAnimationFrame(raf)
  }, [focus?.id, focus?.seq, focus?.zoom, rf, zoomToCard]) // eslint-disable-line react-hooks/exhaustive-deps

  const openNode = useCallback(
    (id: string) => {
      const c = cardOf(boardRef.current, id)
      if (!c) return
      if (!savedViewport.current) savedViewport.current = rf.getViewport()
      setSelectedIds(new Set([id]))
      setAutoFocusId(id)
      zoomToCard(id, 'fit')
    },
    [rf, zoomToCard],
  )

  const escape = useCallback(() => {
    setRefMenuOpen(false)
    if (tool !== 'select') {
      setTool('select')
      return
    }
    setSelectedIds(new Set())
    setAutoFocusId(null)
    const back = savedViewport.current
    savedViewport.current = null
    if (back) void rf.setViewport(back, { duration: 240 })
    if (focusRef.current) propsRef.current.unfocus()
  }, [rf, tool])

  // ─── Pickup / Place / Return ─────────────────────────────────────────────

  const onPickupCard = useCallback((id: string, currentRect?: { x: number; y: number; w: number; h: number }) => {
    const c = cardOf(boardRef.current, id)
    if (!c || c.archived) return
    const wrap = wrapRef.current?.getBoundingClientRect()
    const maxW = wrap ? Math.max(360, wrap.width - 80) : 760
    const maxH = wrap ? Math.max(320, wrap.height - 96) : 640
    const desiredW = Math.min(c.cardW ?? cardNodeWidth(c), maxW, 720)
    const desiredH = Math.min(c.cardH ?? (currentRect?.h ? Math.min(currentRect.h, 580) : 520), maxH)

    setPickedUp((old) => {
      if (old[id]) return old
      const count = Object.keys(old).length
      const defaultX = wrap ? Math.max(24, Math.min(wrap.width - desiredW - 24, wrap.width - desiredW - 36 - count * 24)) : 48
      const defaultY = wrap ? Math.max(24, Math.min(wrap.height - desiredH - 64, 36 + count * 24)) : 48
      const x =
        currentRect && wrap && currentRect.x >= 16 && currentRect.x + desiredW <= wrap.width - 16
          ? Math.round(currentRect.x)
          : Math.round(defaultX)
      const y =
        currentRect && wrap && currentRect.y >= 16 && currentRect.y + desiredH <= wrap.height - 16
          ? Math.round(currentRect.y)
          : Math.round(defaultY)
      return {
        ...old,
        [id]: {
          x,
          y,
          w: Math.round(desiredW),
          h: Math.round(desiredH),
          z: ++pickedZRef.current,
          fromParentId: c.parentId,
        },
      }
    })
    setSelectedIds(new Set([id]))
  }, [])

  const onPlacePickedCard = useCallback(
    (id: string) => {
      const p = pickedUpRef.current[id]
      const c = cardOf(boardRef.current, id)
      const wrap = wrapRef.current?.getBoundingClientRect()
      if (!p || !c || !wrap) {
        setPickedUp((old) => {
          const next = { ...old }
          delete next[id]
          return next
        })
        return
      }
      const flowPt = rf.screenToFlowPosition({ x: wrap.left + p.x, y: wrap.top + p.y })
      if (c.parentId) {
        propsRef.current.actions.promoteCard(id, { x: Math.round(flowPt.x), y: Math.round(flowPt.y) })
      } else {
        propsRef.current.move(id, Math.round(flowPt.x), Math.round(flowPt.y))
      }
      setPickedUp((old) => {
        const next = { ...old }
        delete next[id]
        return next
      })
      setSelectedIds(new Set([id]))
    },
    [rf],
  )

  const onReturnPickedCard = useCallback((id: string) => {
    setPickedUp((old) => {
      if (!old[id]) return old
      const next = { ...old }
      delete next[id]
      return next
    })
  }, [])

  const onMovePickedCard = useCallback((id: string, x: number, y: number) => {
    setPickedUp((old) => (old[id] ? { ...old, [id]: { ...old[id], x, y } } : old))
  }, [])

  const onResizePickedCard = useCallback((id: string, rect: { x: number; y: number; w: number; h?: number }) => {
    setPickedUp((old) => (old[id] ? { ...old, [id]: { ...old[id], x: rect.x, y: rect.y, w: rect.w, ...(rect.h ? { h: rect.h } : {}) } } : old))
  }, [])

  const onBringPickedToFront = useCallback((id: string) => {
    setPickedUp((old) => (old[id] ? { ...old, [id]: { ...old[id], z: ++pickedZRef.current } } : old))
  }, [])

  // ─── Selection & Card Helpers ────────────────────────────────────────────

  const onSelectCard = useCallback((id: string, additive = false) => {
    setRefMenuOpen(false)
    setSelectedIds((old) => {
      if (additive) {
        const next = new Set(old)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      }
      if (old.size === 1 && old.has(id)) return old
      return new Set([id])
    })
  }, [])

  const toggleCode = useCallback((id: string, show: boolean) => {
    setCodeIds((old) => {
      const next = new Set(old)
      if (show) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const editText = useCallback((id: string) => {
    setSelectedIds(new Set([id]))
    setEditingTextId(id)
  }, [])

  const commitText = useCallback((id: string, text: string) => {
    setEditingTextId((cur) => (cur === id ? null : cur))
    propsRef.current.updateDrawing(id, { text })
  }, [])

  const startText = useCallback((at: { x: number; y: number }) => {
    const id = newDrawingId()
    propsRef.current.addDrawing({ id, kind: 'text', x: at.x, y: at.y - (TEXT_SIZE * TEXT_LINE) / 2, text: '', fontSize: TEXT_SIZE, color, strokeWidth })
    setTool('select')
    setSelectedIds(new Set([id]))
    setEditingTextId(id)
  }, [color, strokeWidth])

  const onDrawingResizeEnd = useCallback((id: string, rect: Bounds) => {
    setLiveDrawingSize((old) => {
      if (!(id in old)) return old
      const next = { ...old }
      delete next[id]
      return next
    })
    const d = boardRef.current.drawings.find((x) => x.id === id)
    if (d) propsRef.current.updateDrawing(id, transformShape(d, shapeBounds(d), rect))
  }, [])

  // Sync focus.initialRefs into pendingRefsByCard so Chat picks them up cleanly.
  useEffect(() => {
    if (!focus?.initialRefs?.length) return
    const targetId = focus.id
    const incoming = focus.initialRefs
    setPendingRefsByCard((old) => {
      const prev = old[targetId] ?? []
      const seen = new Set(prev.map((r) => `${r.kind}:${r.id}`))
      const added = incoming.filter((r) => !seen.has(`${r.kind}:${r.id}`))
      return added.length ? { ...old, [targetId]: [...prev, ...added] } : old
    })
    propsRef.current.onConsumedInitialRefs()
  }, [focus?.id, focus?.initialRefs])

  const onAddComposerRef = useCallback((threadId: string, ref: MessageRef, point: { x: number; y: number }) => {
    dropIntoComposer(threadId, { refs: [ref], point })
    setSelectedIds(new Set([threadId]))
    setAutoFocusId(threadId)
  }, [])

  const onConsumedCardRefs = useCallback((cardId: string) => {
    setPendingRefsByCard((old) => {
      if (!(cardId in old)) return old
      const next = { ...old }
      delete next[cardId]
      return next
    })
  }, [])

  const dropChatBlock = useCallback(
    (content: string, point: { x: number; y: number }) => {
      const pt = rf.screenToFlowPosition(point)
      window.getSelection()?.removeAllRanges()
      void propsRef.current.createCardFromChatDrop(content, { x: pt.x - 240, y: pt.y - 24 }).then((id) => {
        if (id) setSelectedIds(new Set([id]))
      })
    },
    [rf],
  )

  // App builds new actions and handlers on every render. Cards get stable ones that call the latest, so CardShell's
  // memo holds when App re-renders.
  const boardActions = useMemo<FrameActions>(() => {
    const latest = () => propsRef.current.actions as unknown as Record<string, (...args: unknown[]) => unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(propsRef.current.actions)) out[key] = (...args: unknown[]) => latest()[key](...args)
    return { ...(out as FrameActions), dropChatBlock }
  }, [dropChatBlock])
  const moveCard = useCallback((id: string, x: number, y: number) => propsRef.current.move(id, x, y), [])
  const resizeCard = useCallback((id: string, rect: CardRect) => propsRef.current.resizeCard(id, rect), [])
  const cardMenu = useCallback((id: string, x: number, y: number) => propsRef.current.frameMenu(id, x, y), [])

  // ─── Drawing Nodes in React Flow ─────────────────────────────────────────

  const drawingNodes = useMemo<CodeboardNode[]>(() => {
    const out: CodeboardNode[] = []
    for (const d of board.drawings) {
      const editing = editingTextId === d.id
      if (d.kind === 'text' && !(d.text ?? '').trim() && !editing) continue
      const sb = shapeBounds(d)
      const pad = drawingPad(d)
      const box = { x: sb.x - pad, y: sb.y - pad, w: sb.w + pad * 2, h: sb.h + pad * 2 }
      const live = liveDrawingSize[d.id]
      const isText = d.kind === 'text'
      out.push({
        id: d.id,
        type: 'drawingNode',
        position: dragPositions[d.id] ?? { x: box.x, y: box.y },
        width: live?.width ?? (isText ? undefined : box.w),
        height: live?.height ?? (isText ? undefined : box.h),
        measured: isText && !live ? measuredDrawings[d.id] : undefined,
        selected: selectedIds.has(d.id),
        draggable: !editing,
        zIndex: 5,
        className: isText ? 'draw-node-wrap text' : 'draw-node-wrap',
        data: {
          drawing: d,
          box,
          editing,
          liveScale: isText && live ? live.height / textBox(d).h : 1,
          onEditText: editText,
          onCommitText: commitText,
          onResizeEnd: onDrawingResizeEnd,
        },
      })
    }
    return out
  }, [board.drawings, dragPositions, liveDrawingSize, measuredDrawings, selectedIds, editingTextId, editText, commitText, onDrawingResizeEnd])

  // Drop stale selections when cards or drawings disappear.
  useEffect(() => {
    const valid = new Set([...board.cards.filter((c) => !c.archived).map((c) => c.id), ...board.drawings.map((d) => d.id)])
    setSelectedIds((old) => {
      const kept = [...old].filter((id) => valid.has(id))
      return kept.length === old.size ? old : new Set(kept)
    })
  }, [board.cards, board.drawings])

  // ─── React Flow Events (drawings + viewport) ─────────────────────────────

  const onNodesChange: OnNodesChange<CodeboardNode> = useCallback((changes) => {
    const pos: Record<string, { x: number; y: number }> = {}
    const size: Record<string, { width: number; height: number }> = {}
    const live: Record<string, { width: number; height: number }> = {}
    const sel: { id: string; selected: boolean }[] = []
    for (const ch of changes) {
      if (ch.type === 'position' && ch.position) pos[ch.id] = ch.position
      else if (ch.type === 'dimensions' && ch.dimensions) {
        size[ch.id] = ch.dimensions
        if (ch.resizing && ch.setAttributes) live[ch.id] = ch.dimensions
      } else if (ch.type === 'select') sel.push({ id: ch.id, selected: ch.selected })
    }
    if (Object.keys(pos).length) setDragPositions((old) => ({ ...old, ...pos }))
    if (Object.keys(size).length) {
      setMeasuredDrawings((old) =>
        Object.entries(size).some(([id, d]) => old[id]?.width !== d.width || old[id]?.height !== d.height) ? { ...old, ...size } : old,
      )
    }
    if (Object.keys(live).length) setLiveDrawingSize((old) => ({ ...old, ...live }))
    if (sel.length) {
      setSelectedIds((old) => {
        const next = new Set(old)
        for (const s of sel) {
          if (s.selected) next.add(s.id)
          else next.delete(s.id)
        }
        return next.size === old.size && [...next].every((id) => old.has(id)) ? old : next
      })
    }
  }, [])

  const finishDrawingDrag = useCallback((dragged: CodeboardNode[]) => {
    setIsDraggingCanvas(false)
    const p = propsRef.current
    const drawingIds: string[] = []
    let delta: { dx: number; dy: number } | null = null
    for (const n of dragged) {
      if (n.type === 'drawingNode') {
        drawingIds.push(n.id)
        delta ??= { dx: n.position.x - n.data.box.x, dy: n.position.y - n.data.box.y }
      }
    }
    if (drawingIds.length && delta && (delta.dx || delta.dy)) p.moveDrawings(drawingIds, delta.dx, delta.dy)
    setDragPositions((old) => {
      const next = { ...old }
      for (const n of dragged) delete next[n.id]
      return next
    })
  }, [])

  const onBeforeDelete: OnBeforeDelete<CodeboardNode, Edge> = useCallback(async ({ nodes: ns }) => {
    if (editingRef.current) return false
    const drawings = ns.filter((n) => n.type === 'drawingNode')
    if (!drawings.length) return false
    return { nodes: drawings, edges: [] }
  }, [])

  const centerFlowPoint = useCallback(() => {
    const r = wrapRef.current?.getBoundingClientRect()
    if (!r) return { x: 240, y: 180 }
    return rf.screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
  }, [rf])

  const screenToFlow = useCallback((pt: { x: number; y: number }) => rf.screenToFlowPosition(pt), [rf])

  // ─── Keyboard ────────────────────────────────────────────────────────────

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || propsRef.current.keysBlocked) return
      const typing = isTyping(e.target)
      if (e.key === 'Escape') {
        if (typing) {
          ;(e.target as HTMLElement).blur()
          if (!focusRef.current) return
        }
        escape()
        return
      }
      if (typing || editingRef.current) return
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        propsRef.current.undoDrawing()
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === 'Enter' && soleSelectedRef.current) {
        const d = boardRef.current.drawings.find((x) => x.id === soleSelectedRef.current)
        if (d?.kind === 'text') {
          e.preventDefault()
          editText(d.id)
        }
        return
      }
      const next = TOOL_KEYS[e.key.toLowerCase()]
      if (next) {
        setTool(next)
        if (next !== 'select') setSelectedIds(new Set())
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [escape, editText])

  // Pasted images, videos, or bare URLs land in the middle of the screen.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (isTyping(e.target)) return
      const media = Array.from(e.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/') || f.type.startsWith('video/'))
      if (media.length) {
        e.preventDefault()
        const at = centerFlowPoint()
        void readFiles(media).then((list) => propsRef.current.importMediaData(list, at))
        return
      }
      const text = e.clipboardData?.getData('text/plain')?.trim() ?? ''
      if (/^https?:\/\/\S+$/i.test(text) && !/\s/.test(text)) {
        e.preventDefault()
        propsRef.current.addBrowserAt(centerFlowPoint(), text)
      }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [centerFlowPoint])

  // ─── Drag and Drop: reply text forks on board; media files import ────────

  const onDragOver = (e: React.DragEvent) => {
    const types = Array.from(e.dataTransfer.types)
    if (!types.includes(CODEBOARD_DRAG_MIME) && !types.includes('Files')) return
    const overCard = (e.target as HTMLElement).closest?.('[data-frame-id]')
    if (overCard && types.includes(CODEBOARD_DRAG_MIME)) {
      setDropActive(false)
      return
    }
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    setDropActive(true)
  }

  const onDragLeave = (e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as globalThis.Node | null)) setDropActive(false)
  }

  const onDrop = (e: React.DragEvent) => {
    setDropActive(false)
    const raw = e.dataTransfer.getData(CODEBOARD_DRAG_MIME)
    if (raw) {
      e.preventDefault()
      try {
        const payload = JSON.parse(raw) as DragTurnPayload
        if (payload.kind === 'codeboard-turn' && payload.quote) {
          dropChatBlock(payload.quote, { x: e.clientX, y: e.clientY })
        }
      } catch {
        /* ignore malformed payload */
      }
      return
    }
    const dropped = Array.from(e.dataTransfer.files || [])
    if (!dropped.length) return
    e.preventDefault()
    const at = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY })
    // Files open in place as file cards. Images and videos from outside the project are copied into the board's
    // assets (a Desktop screenshot may not stay there); ones already in the project open in place.
    const openPaths: string[] = []
    const media: File[] = []
    for (const f of dropped) {
      const p = boardStore.pathForFile(f)
      const isMedia = f.type.startsWith('image/') || f.type.startsWith('video/')
      const inProject = Boolean(p && codebasePath && projectRelative(codebasePath, p) !== undefined)
      // Any other file opens in place too (a viewer for its format, else the generic file view).
      if (p && (!isMedia || inProject)) openPaths.push(p)
      else if (isMedia) media.push(f)
    }
    if (openPaths.length) props.openFilesAt(openPaths, at)
    if (media.length) void readFiles(media).then((list) => props.importMediaData(list, at))
  }

  // ─── Drawing Tools ───────────────────────────────────────────────────────

  /**
   * The image card under the pointer, if the topmost card there is one: drawing on it makes marks that belong to the
   * card (core/images.ts). Its picture's box is returned in board coordinates.
   */
  const annotateTargetAt = (clientX: number, clientY: number): { cardId: string; rect: Rect } | undefined => {
    for (const el of document.elementsFromPoint(clientX, clientY)) {
      // A board drawing over the card wins; layers that aren't a card (the capture overlay, wrappers) are looked past.
      if (el.closest('.react-flow__node')) return undefined
      if (!el.closest('.rf-card')) continue
      const stage = el.closest<HTMLElement>('[data-annotate-card]')
      if (!stage?.dataset.annotateCard) return undefined
      const r = stage.getBoundingClientRect()
      const a = rf.screenToFlowPosition({ x: r.left, y: r.top })
      const b = rf.screenToFlowPosition({ x: r.right, y: r.bottom })
      if (b.x - a.x < 1 || b.y - a.y < 1) return undefined
      return { cardId: stage.dataset.annotateCard, rect: { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y } }
    }
    return undefined
  }

  const eraseAt = (clientX: number, clientY: number) => {
    const pt = rf.screenToFlowPosition({ x: clientX, y: clientY })
    const tolerance = 14 / Math.max(0.2, rf.getViewport().zoom)
    const target = annotateTargetAt(clientX, clientY)
    if (target) {
      const card = cardOf(boardRef.current, target.cardId)
      if (!annotationsHidden(card)) {
        const mark = [...annotationsOf(card)].reverse().find((a) => pointInShape(pt.x, pt.y, fromImageSpace(a, target.rect), tolerance))
        if (mark) return actions.removeAnnotations?.(target.cardId, [mark.id])
      }
    }
    const hit = [...boardRef.current.drawings].reverse().find((d) => pointInShape(pt.x, pt.y, d, tolerance))
    if (hit) props.removeDrawings([hit.id])
  }

  const onDrawPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !isDrawingTool) return
    e.preventDefault()
    e.stopPropagation()
    const start = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY })
    // Over an image card, the same tools draw on the picture instead of the board.
    const target = tool === 'eraser' ? undefined : annotateTargetAt(e.clientX, e.clientY)

    if (tool === 'text') {
      if (target && actions.addAnnotation) {
        const id = newDrawingId()
        const draft = { kind: 'text' as const, x: start.x, y: start.y - (TEXT_SIZE * TEXT_LINE) / 2, text: '', fontSize: TEXT_SIZE, color, strokeWidth }
        actions.addAnnotation(target.cardId, { ...toImageSpace(draft, target.rect), id, createdAt: Date.now() })
        setTool('select')
        editAnnotationText({ cardId: target.cardId, id })
        return
      }
      startText(start)
      return
    }
    if (tool === 'eraser') {
      eraseAt(e.clientX, e.clientY)
      const onMove = (ev: PointerEvent) => eraseAt(ev.clientX, ev.clientY)
      const onUp = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      return
    }

    let draft: Omit<DrawingShape, 'id' | 'createdAt'>
    if (tool === 'freehand') draft = { kind: 'freehand', x: start.x, y: start.y, points: [{ x: start.x, y: start.y }], color, strokeWidth }
    else if (tool === 'arrow') draft = { kind: 'arrow', x: start.x, y: start.y, points: [start, start], color, strokeWidth }
    else draft = { kind: tool, x: start.x, y: start.y, w: 0, h: 0, color, strokeWidth }
    /** Normalized (rect and ellipse boxes have positive sizes). */
    const settled = (d: typeof draft) => {
      if (d.kind !== 'rect' && d.kind !== 'ellipse') return d
      const b = shapeBounds({ ...d, id: '', createdAt: 0 })
      return { ...d, x: b.x, y: b.y, w: b.w, h: b.h }
    }
    // The mark being drawn shows on the image card (cards sit above the board's drawing layer).
    const showLive = (d: typeof draft) =>
      target ? setLiveAnnotation({ cardId: target.cardId, shape: { ...toImageSpace(settled(d), target.rect), id: 'live', createdAt: 0 } }) : setLiveShape(d)
    showLive(draft)

    const onMove = (ev: PointerEvent) => {
      const pt = rf.screenToFlowPosition({ x: ev.clientX, y: ev.clientY })
      if (draft.kind === 'freehand') {
        const pts = draft.points ?? []
        const last = pts[pts.length - 1]
        if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) > 3) draft = { ...draft, points: [...pts, pt] }
      } else if (draft.kind === 'arrow') {
        draft = { ...draft, points: [start, pt] }
      } else {
        draft = { ...draft, w: pt.x - start.x, h: pt.y - start.y }
      }
      showLive(draft)
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      setLiveShape(null)
      if (target) setLiveAnnotation(null)
      const meaningful =
        draft.kind === 'freehand'
          ? (draft.points?.length ?? 0) >= 2
          : draft.kind === 'arrow'
            ? Math.hypot((draft.points?.[1]?.x ?? 0) - start.x, (draft.points?.[1]?.y ?? 0) - start.y) > 12
            : Math.abs(draft.w ?? 0) > 10 || Math.abs(draft.h ?? 0) > 10
      if (!meaningful) return
      draft = settled(draft)
      const id = newDrawingId()
      if (target && actions.addAnnotation) {
        actions.addAnnotation(target.cardId, { ...toImageSpace(draft, target.rect), id, createdAt: Date.now() })
        if (draft.kind !== 'freehand') setTool('select')
        return
      }
      props.addDrawing({ ...draft, id })
      if (draft.kind !== 'freehand') {
        setTool('select')
        setSelectedIds(new Set([id]))
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  // ─── Selection Bar ───────────────────────────────────────────────────────

  // ─── Marquee selection (select tool, drag on empty board) ────────────────
  // Cards are drawn in their own layer above React Flow, so React Flow's selection box would sit under them and
  // only ever pick drawings. This box is drawn above the cards and selects cards and drawings it touches.
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const justMarqueed = useRef(false)
  const startMarquee = (e: React.PointerEvent) => {
    if (tool !== 'select' || e.button !== 0) return
    if (!(e.target as HTMLElement).classList?.contains('react-flow__pane')) return
    const wrap = wrapRef.current
    if (!wrap) return
    const r = wrap.getBoundingClientRect()
    const sx = e.clientX - r.left
    const sy = e.clientY - r.top
    const base = e.shiftKey || e.metaKey || e.ctrlKey ? new Set(selectedIds) : new Set<string>()
    let moved = false
    const hits = (box: { x: number; y: number; w: number; h: number }) => {
      const vp = rf.getViewport()
      const fx0 = (box.x - vp.x) / vp.zoom
      const fy0 = (box.y - vp.y) / vp.zoom
      const fx1 = (box.x + box.w - vp.x) / vp.zoom
      const fy1 = (box.y + box.h - vp.y) / vp.zoom
      const touches = (x: number, y: number, w: number, h: number) => x < fx1 && x + w > fx0 && y < fy1 && y + h > fy0
      const out: string[] = []
      for (const c of boardRef.current.cards) {
        if (c.parentId || c.archived || pickedUpRef.current[c.id]) continue
        const m = cardMeasuredRef.current[c.id]
        if (touches(c.x, c.y, m?.width ?? cardNodeWidth(c), m?.height ?? c.cardH ?? 420)) out.push(c.id)
      }
      for (const n of rf.getNodes()) {
        const w = n.measured?.width ?? n.width ?? 0
        const h = n.measured?.height ?? n.height ?? 0
        if (touches(n.position.x, n.position.y, w, h)) out.push(n.id)
      }
      return out
    }
    const onMove = (ev: PointerEvent) => {
      const x = ev.clientX - r.left
      const y = ev.clientY - r.top
      if (!moved && Math.hypot(x - sx, y - sy) < 4) return
      moved = true
      const box = { x: Math.min(sx, x), y: Math.min(sy, y), w: Math.abs(x - sx), h: Math.abs(y - sy) }
      setMarquee(box)
      const next = new Set(base)
      for (const id of hits(box)) next.add(id)
      setSelectedIds((old) => (old.size === next.size && [...next].every((id) => old.has(id)) ? old : next))
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      setMarquee(null)
      if (!moved) return
      // The release also clicks the pane, which would clear what was just selected.
      justMarqueed.current = true
      window.setTimeout(() => (justMarqueed.current = false), 0)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const selectedDrawings = board.drawings.filter((d) => selectedIds.has(d.id))
  const showSelectionBar = selectedIds.size > 1 || selectedDrawings.length > 0
  const showStyle = (isDrawingTool && tool !== 'eraser') || selectedDrawings.length > 0

  const pickColor = (c: string) => {
    setColor(c)
    for (const d of selectedDrawings) props.updateDrawing(d.id, { color: c })
  }
  const pickWidth = (w: number) => {
    setStrokeWidth(w)
    for (const d of selectedDrawings) if (d.kind !== 'text') props.updateDrawing(d.id, { strokeWidth: w })
  }

  const buildSelectedRefs = async (): Promise<{ refs: MessageRef[]; anchor: { x: number; y: number } }> => {
    const refs: MessageRef[] = []
    let anchor = centerFlowPoint()
    for (const id of selectedIds) {
      const c = cardOf(board, id)
      if (c && !c.archived) {
        refs.push(cardRefOf(c))
        const root = rootOfCard(board, c)
        anchor = { x: root.x + cardNodeWidth(root) + GAP_X, y: root.y }
      }
    }
    if (selectedDrawings.length) {
      const exported = exportDrawingsPng(selectedDrawings)
      const asset = exported ? await props.saveDrawingSnapshot(exported.dataUrl) : undefined
      const first = shapeBounds(selectedDrawings[0])
      anchor = { x: first.x + first.w + GAP_X, y: first.y }
      refs.push({
        kind: 'drawing',
        id: selectedDrawings.map((d) => d.id).join(','),
        title: selectedDrawings.length === 1 && selectedDrawings[0].kind === 'text' ? `Note: ${selectedDrawings[0].text?.slice(0, 24)}` : 'Board sketch',
        asset,
        summary: exported?.summary ?? `Drawing with ${selectedDrawings.length} shape(s).`,
      })
    }
    return { refs, anchor }
  }

  const renderLiveShape = (d: Omit<DrawingShape, 'id' | 'createdAt'>) => {
    const common = { fill: 'none', stroke: d.color, strokeWidth: d.strokeWidth, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const }
    if (d.kind === 'freehand' && d.points?.length) return <path d={smoothPath(d.points)} {...common} />
    if (d.kind === 'rect') {
      const b = shapeBounds({ ...d, id: '', createdAt: 0 })
      return <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={12} {...common} />
    }
    if (d.kind === 'ellipse') return <ellipse cx={d.x + (d.w ?? 0) / 2} cy={d.y + (d.h ?? 0) / 2} rx={Math.abs(d.w ?? 0) / 2} ry={Math.abs(d.h ?? 0) / 2} {...common} />
    if (d.kind === 'arrow' && d.points && d.points.length >= 2) {
      const [p1, p2] = d.points
      return (
        <g>
          <line x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} {...common} />
          <path d={arrowHead(p1, p2, Math.max(12, d.strokeWidth * 2.4))} {...common} />
        </g>
      )
    }
    return null
  }

  const isEmpty = rootCards(board).length === 0 && board.drawings.length === 0
  const targetThreads = threadCards(board).filter((t) => !t.parentId)

  const toolButton = (t: Tool, label: string, title: string, icon: React.ReactNode) => (
    <button type="button" className={tool === t ? 'on' : ''} title={title} aria-label={label} aria-pressed={tool === t} onClick={() => setTool(t)}>
      {icon}
    </button>
  )

  return (
    <div
      ref={wrapRef}
      className={`canvas rf-board tool-${tool}${dropActive ? ' drop-active' : ''}`}
      data-focus-id={focus?.id ?? ''}
      role="region"
      aria-label="Board"
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onPointerDown={startMarquee}
      onDoubleClick={(e) => {
        if (tool !== 'select' || !(e.target as HTMLElement).classList.contains('react-flow__pane')) return
        startText(rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }))
      }}
    >
      <ReactFlow
        nodes={drawingNodes}
        edges={EMPTY_EDGES}
        nodeTypes={nodeTypes}
        defaultViewport={initialViewport}
        minZoom={MIN_ZOOM}
        maxZoom={MAX_ZOOM}
        panOnScroll
        zoomOnPinch
        zoomOnDoubleClick={false}
        panOnDrag={tool === 'pan' ? true : [1]}
        selectionOnDrag={false}
        selectionMode={SelectionMode.Partial}
        multiSelectionKeyCode={['Shift', 'Meta', 'Control']}
        nodesDraggable={!isDrawingTool}
        nodesConnectable={false}
        elementsSelectable={!isDrawingTool}
        deleteKeyCode={['Backspace', 'Delete']}
        onBeforeDelete={onBeforeDelete}
        onNodesDelete={(ns) => {
          const ids = ns.filter((n) => n.type === 'drawingNode').map((n) => n.id)
          if (ids.length) props.removeDrawings(ids)
        }}
        onNodesChange={onNodesChange}
        onNodeDragStart={() => setIsDraggingCanvas(true)}
        onNodeDragStop={(_e, _node, dragged) => finishDrawingDrag(dragged)}
        onSelectionDragStart={() => setIsDraggingCanvas(true)}
        onSelectionDragStop={(_e, dragged) => finishDrawingDrag(dragged)}
        // Panning/zooming only toggles a class (iframes and webviews stop taking the pointer), so a move doesn't
        // re-render every card when it starts and stops.
        onMoveStart={() => wrapRef.current?.classList.add('is-moving')}
        onMoveEnd={() => wrapRef.current?.classList.remove('is-moving')}
        onPaneClick={() => {
          if (justMarqueed.current) return
          setRefMenuOpen(false)
          setSelectedIds(new Set())
          setAutoFocusId(null)
          if (focusRef.current) {
            savedViewport.current = null
            props.unfocus()
          }
        }}
        onPaneContextMenu={(e) => {
          e.preventDefault()
          if (isDrawingTool) return
          const pt = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY })
          setAddMenu({ clientX: e.clientX, clientY: e.clientY, at: { x: Math.round(pt.x), y: Math.round(pt.y) } })
        }}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={24} size={1.5} color="#282a31" />
        {liveShape && (
          <ViewportPortal>
            <svg className="draw-layer rf-draw-layer" aria-hidden="true">
              {renderLiveShape(liveShape)}
            </svg>
          </ViewportPortal>
        )}
      </ReactFlow>

      {/* Flat zero-unmount CardStage: canvas cards, attached split panes, and viewport-picked cards */}
      <CardStage
        board={board}
        codebasePath={codebasePath}
        viewportRef={viewportRef}
        registerViewportSync={registerViewportSync}
        measuredRef={cardMeasuredRef}
        selectedIds={selectedIds}
        soleSelected={soleSelected}
        autoFocusId={autoFocusId}
        pendingRefsByCard={pendingRefsByCard}
        onConsumedCardRefs={onConsumedCardRefs}
        pickedUp={pickedUp}
        codeIds={codeIds}
        isCanvasDragging={isDraggingCanvas}
        agentControls={props.agentControls}
        actions={boardActions}
        screenToFlow={screenToFlow}
        onSelectCard={onSelectCard}
        onOpenCard={openNode}
        onToggleCode={toggleCode}
        onMoveCard={moveCard}
        onResizeCard={resizeCard}
        onCardContextMenu={cardMenu}
        onPickupCard={onPickupCard}
        onPlacePickedCard={onPlacePickedCard}
        onReturnPickedCard={onReturnPickedCard}
        onMovePickedCard={onMovePickedCard}
        onResizePickedCard={onResizePickedCard}
        onBringPickedToFront={onBringPickedToFront}
        onAddComposerRef={onAddComposerRef}
        onDragStateChange={setIsDraggingCanvas}
      />

      {isDrawingTool && <div className={`draw-capture tool-${tool}`} onPointerDown={onDrawPointerDown} aria-label={`Drawing canvas (${tool})`} />}

      <div className="board-toolbar" role="toolbar" aria-label="Board tools" onMouseDown={(e) => e.stopPropagation()}>
        {toolButton('select', 'Select tool', 'Select — V', <MousePointer2 size={15} strokeWidth={1.55} />)}
        {toolButton('pan', 'Pan tool', 'Move the board — H (or hold Space)', <Hand size={15} strokeWidth={1.55} />)}
        <span className="tb-sep" />
        {toolButton('freehand', 'Pen tool', 'Draw — P', <Pencil size={15} strokeWidth={1.55} />)}
        {toolButton('rect', 'Draw rectangle', 'Rectangle — R', <Square size={15} strokeWidth={1.55} />)}
        {toolButton('ellipse', 'Draw ellipse', 'Ellipse — O', <Circle size={15} strokeWidth={1.55} />)}
        {toolButton('arrow', 'Draw arrow', 'Arrow — A', <ArrowUpRight size={15} strokeWidth={1.55} />)}
        {toolButton(
          'text',
          'Text tool',
          'Text — T (or double-click the board)',
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3.5 3.5h9M8 3.5v9" />
          </svg>,
        )}
        {toolButton('eraser', 'Eraser tool', 'Eraser — E', <Eraser size={15} strokeWidth={1.55} />)}
        {board.drawings.length > 0 && (
          <button type="button" title="Undo last drawing — ⌘Z" aria-label="Undo drawing" onClick={props.undoDrawing}>
            <Undo2 size={15} strokeWidth={1.55} />
          </button>
        )}
        {showStyle && (
          <>
            <span className="tb-sep" />
            <div className="tb-colors" aria-label="Stroke color">
              {COLORS.map((c) => (
                <button key={c} type="button" className={`swatch${color === c ? ' on' : ''}`} style={{ background: c }} aria-label={`Color ${c}`} onClick={() => pickColor(c)} />
              ))}
            </div>
            <div className="tb-widths" aria-label="Stroke width">
              {WIDTHS.map((w) => (
                <button key={w} type="button" className={strokeWidth === w ? 'on' : ''} aria-label={`Width ${w}`} onClick={() => pickWidth(w)}>
                  <i style={{ width: Math.min(12, w + 2), height: Math.min(12, w + 2) }} />
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      {marquee && (
        <div className="board-marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }} aria-hidden="true" />
      )}

      {showSelectionBar && (
        <div className="selection-bar" role="region" aria-label="Selection actions" onMouseDown={(e) => e.stopPropagation()}>
          <span className="sel-count">{selectedIds.size} selected</span>
          <button
            type="button"
            className="action"
            onClick={() => {
              void buildSelectedRefs().then(({ refs, anchor }) => {
                if (!refs.length) return
                setSelectedIds(new Set())
                props.startThreadWithRefs(refs, anchor)
              })
            }}
          >
            <MessageSquarePlus size={13} /> New thread with selection
          </button>
          {targetThreads.length > 0 && (
            <div className="sel-menu-wrap">
              <button type="button" className="action secondary" onClick={() => setRefMenuOpen((o) => !o)}>
                Add to thread…
              </button>
              {refMenuOpen && (
                <div className="sel-thread-menu" role="menu">
                  {targetThreads.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setRefMenuOpen(false)
                        void buildSelectedRefs().then(({ refs }) => {
                          if (!refs.length) return
                          setSelectedIds(new Set())
                          props.addRefsToThread(t.id, refs)
                        })
                      }}
                    >
                      {t.title}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {selectedDrawings.length > 0 && (
            <button
              type="button"
              className="iconbtn"
              title="Delete selected drawings"
              aria-label="Delete selected drawings"
              onClick={() => {
                props.removeDrawings(selectedDrawings.map((d) => d.id))
                setSelectedIds((old) => new Set([...old].filter((id) => !selectedDrawings.some((d) => d.id === id))))
              }}
            >
              <Trash2 size={14} />
            </button>
          )}
          <button type="button" className="iconbtn" aria-label="Clear selection" onClick={() => setSelectedIds(new Set())}>
            <X size={14} />
          </button>
        </div>
      )}

      {addMenu && (
        <AddCardMenu
          state={addMenu}
          onPick={(kind, at) => props.addCardAt(kind, at)}
          onOpenFile={(at) => props.openFileDialog(at)}
          onClose={closeAddMenu}
        />
      )}

      {isEmpty && (
        <div className="canvas-empty-cta">
          <div className="empty-board-mark" aria-hidden="true">
            <Layers size={20} />
          </div>
          <p className="empty-board-title">Start building on your board</p>
          <p className="hint">
            <span className="hint-seg">Right-click to add a card</span>
            <span className="hint-dot" aria-hidden="true">·</span>
            <span className="hint-seg">drag any card into a thread to reference it</span>
            <span className="hint-dot" aria-hidden="true">·</span>
            <span className="hint-seg">pin any card to the viewport</span>
          </p>
          <div className="empty-board-actions">
            <button type="button" className="empty-cta-btn primary" onClick={() => props.addCardAt('thread', { x: 160, y: 120 })}>
              <MessageSquarePlus size={14} />
              <span>New thread</span>
            </button>
            <button type="button" className="empty-cta-btn" onClick={() => props.addCardAt('doc', { x: 160, y: 120 })}>
              <FilePlus2 size={14} />
              <span>New doc</span>
            </button>
            <button type="button" className="empty-cta-btn" onClick={() => props.openFileDialog({ x: 160, y: 120 })}>
              <FolderOpen size={14} />
              <span>Open file…</span>
            </button>
          </div>
        </div>
      )}
      {dropActive && <div className="drop-overlay">Drop onto the board</div>}
    </div>
  )
}

export function Canvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <BoardFlow {...props} />
    </ReactFlowProvider>
  )
}
