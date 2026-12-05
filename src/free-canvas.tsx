// Free-placement infinite canvas (Excalidraw-like board): smooth pan/zoom, dot grid,
// double-click to place elements anywhere, animated jump-to-element viewport movement.
import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { Ref } from 'react'
import { Archive, Plus, Scan, Table2, ZoomIn, ZoomOut } from 'lucide-react'
import type { CanvasElement, ElementGraphInfo, ElementKind, QuestionThread, ViewportState } from './canvas-model'
import { ElementCard } from './element-card'
import type { ElementContextRequest } from './element-card'
import type { LinkActivation } from './rich-body'

const MIN_SCALE = 0.2
const MAX_SCALE = 1.8

export type FreeCanvasHandle = {
  jumpTo: (elementId: string) => void
  fitAll: () => void
  getCenterWorld: () => { x: number; y: number }
}

export function FreeCanvas({
  boardId,
  elements,
  graph,
  elementsById,
  questions,
  initialViewport,
  selectedId,
  editingId,
  autoFocusPromptId,
  hasConnection,
  archivedCount,
  archiveOpen,
  filterTag,
  busyElements,
  undoMap,
  onViewportChange,
  onSelect,
  onBringToFront,
  onMoveElement,
  onResizeElement,
  onUpdateElement,
  onCreateElementAt,
  onStartEdit,
  onStopEdit,
  onArchiveElement,
  onToggleArchive,
  onUndoElement,
  onRestoreSnapshot,
  onSubmitCardPrompt,
  onActivateLink,
  onElementContextMenu,
  onCanvasContextMenu,
  onOpenAiPrompt,
  onOpenExternal,
  onAttachFiles,
  onPeekElement,
  onManageConnections,
  ref,
}: {
  boardId: string
  elements: CanvasElement[]
  graph: Map<string, ElementGraphInfo>
  elementsById: Map<string, CanvasElement>
  questions: Record<string, QuestionThread>
  initialViewport?: ViewportState
  selectedId?: string
  editingId?: string
  autoFocusPromptId?: string
  hasConnection: boolean
  archivedCount: number
  archiveOpen: boolean
  filterTag?: string
  busyElements: Set<string>
  undoMap: Record<string, string>
  onViewportChange: (vp: ViewportState) => void
  onSelect: (id?: string) => void
  onBringToFront: (id: string) => void
  onMoveElement: (id: string, x: number, y: number, commit: boolean) => void
  onResizeElement: (id: string, width: number, commit: boolean) => void
  onUpdateElement: (id: string, patch: Partial<Pick<CanvasElement, 'title' | 'body' | 'kind'>>) => void
  onCreateElementAt: (x: number, y: number, kind?: ElementKind, opts?: { focusPrompt?: boolean; startEditing?: boolean }) => void
  onStartEdit: (id: string) => void
  onStopEdit: () => void
  onArchiveElement: (id: string) => void
  onToggleArchive: () => void
  onUndoElement: (id: string) => void
  onRestoreSnapshot: (id: string, body: string) => void
  onSubmitCardPrompt: (id: string, prompt: string) => void
  onActivateLink: (act: LinkActivation) => void
  onElementContextMenu: (req: ElementContextRequest) => void
  onCanvasContextMenu: (at: { clientX: number; clientY: number; worldX: number; worldY: number }) => void
  onOpenAiPrompt: (elementId: string, rect: DOMRect) => void
  onOpenExternal: (url: string) => void
  onAttachFiles: (elementId: string, files: File[]) => void
  onPeekElement: (sourceElementId: string, targetId: string, rect: DOMRect, relationship?: string) => void
  onManageConnections: () => void
  ref?: Ref<FreeCanvasHandle>
}) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const [vp, setVp] = useState<ViewportState>(() => initialViewport ?? { x: 40, y: 40, scale: 0.85 })
  const vpRef = useRef(vp)
  vpRef.current = vp

  const [panning, setPanning] = useState(false)
  const [spaceDown, setSpaceDown] = useState(false)
  const [jumpedId, setJumpedId] = useState<string>()
  const animRef = useRef<number>(0)
  const persistTimer = useRef<number>(0)

  const commitVp = useCallback(
    (next: ViewportState) => {
      vpRef.current = next
      setVp(next)
      window.clearTimeout(persistTimer.current)
      persistTimer.current = window.setTimeout(() => onViewportChange(next), 280)
    },
    [onViewportChange],
  )

  useEffect(() => {
    return () => {
      cancelAnimationFrame(animRef.current)
      window.clearTimeout(persistTimer.current)
    }
  }, [])

  const animateTo = useCallback(
    (target: ViewportState) => {
      cancelAnimationFrame(animRef.current)
      const from = vpRef.current
      const start = performance.now()
      const duration = 260
      const step = (now: number) => {
        const t = Math.min(1, (now - start) / duration)
        const ease = 1 - Math.pow(1 - t, 3)
        const cur: ViewportState = {
          x: from.x + (target.x - from.x) * ease,
          y: from.y + (target.y - from.y) * ease,
          scale: from.scale + (target.scale - from.scale) * ease,
        }
        vpRef.current = cur
        setVp(cur)
        if (t < 1) animRef.current = requestAnimationFrame(step)
        else commitVp(target)
      }
      animRef.current = requestAnimationFrame(step)
    },
    [commitVp],
  )

  const zoomAt = useCallback(
    (requested: number, screenX?: number, screenY?: number) => {
      cancelAnimationFrame(animRef.current)
      const pane = viewportRef.current
      if (!pane) return
      const cur = vpRef.current
      const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, requested))
      const px = screenX ?? pane.clientWidth / 2
      const py = screenY ?? pane.clientHeight / 2
      const worldX = (px - cur.x) / cur.scale
      const worldY = (py - cur.y) / cur.scale
      commitVp({
        x: px - worldX * nextScale,
        y: py - worldY * nextScale,
        scale: nextScale,
      })
    },
    [commitVp],
  )

  const jumpTo = useCallback(
    (elementId: string) => {
      const pane = viewportRef.current
      const el = elementsById.get(elementId)
      if (!pane || !el) return
      const domCard = pane.querySelector<HTMLElement>(`article[data-element-id="${CSS.escape(elementId)}"]`)
      const cardH = domCard ? domCard.offsetHeight : 280
      const targetScale = Math.max(0.9, Math.min(1.05, vpRef.current.scale))
      const centerX = el.x + el.width / 2
      const centerY = el.y + Math.min(cardH, 420) / 2
      const target: ViewportState = {
        x: pane.clientWidth / 2 - centerX * targetScale,
        y: pane.clientHeight / 2 - centerY * targetScale,
        scale: targetScale,
      }
      onSelect(elementId)
      onBringToFront(elementId)
      setJumpedId(elementId)
      window.setTimeout(() => setJumpedId((cur) => (cur === elementId ? undefined : cur)), 1300)
      animateTo(target)
    },
    [elementsById, onSelect, onBringToFront, animateTo],
  )

  const fitAll = useCallback(() => {
    const pane = viewportRef.current
    if (!pane || !elements.length) return
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const el of elements) {
      const domCard = pane.querySelector<HTMLElement>(`article[data-element-id="${CSS.escape(el.id)}"]`)
      const h = domCard ? domCard.offsetHeight : 260
      minX = Math.min(minX, el.x)
      minY = Math.min(minY, el.y)
      maxX = Math.max(maxX, el.x + el.width)
      maxY = Math.max(maxY, el.y + h)
    }
    const pad = 64
    const contentW = Math.max(200, maxX - minX)
    const contentH = Math.max(200, maxY - minY)
    const nextScale = Math.min(
      1,
      Math.max(MIN_SCALE, Math.min((pane.clientWidth - pad * 2) / contentW, (pane.clientHeight - pad * 2) / contentH)),
    )
    const cx = (minX + maxX) / 2
    const cy = (minY + maxY) / 2
    animateTo({
      x: pane.clientWidth / 2 - cx * nextScale,
      y: pane.clientHeight / 2 - cy * nextScale,
      scale: nextScale,
    })
  }, [elements, animateTo])

  const getCenterWorld = useCallback(() => {
    const pane = viewportRef.current
    const cur = vpRef.current
    if (!pane) return { x: 120, y: 120 }
    return {
      x: Math.round((pane.clientWidth / 2 - cur.x) / cur.scale - 180),
      y: Math.round((pane.clientHeight / 2 - cur.y) / cur.scale - 120),
    }
  }, [])

  useImperativeHandle(ref, () => ({ jumpTo, fitAll, getCenterWorld }), [jumpTo, fitAll, getCenterWorld])

  // Track Spacebar for hand-panning anywhere on the board.
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (
        e.code === 'Space' &&
        !(e.target as HTMLElement)?.closest('input, textarea, select, [contenteditable="true"]')
      ) {
        setSpaceDown(true)
      }
    }
    const up = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpaceDown(false)
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [])

  // Wheel pan + Cmd/Ctrl/pinch zoom.
  useEffect(() => {
    const pane = viewportRef.current
    if (!pane) return
    const onWheel = (e: WheelEvent) => {
      // Let scrollable textareas or overflowing tables scroll naturally unless zooming.
      const target = e.target as HTMLElement
      if (!e.ctrlKey && !e.metaKey) {
        const scrollable = target.closest(
          '.ccard-textarea, .viz-timeline, .rich-table-wrap, .ccard-prompt-history, .rich-editor-content',
        ) as HTMLElement | null
        if (scrollable) {
          const canScrollY = scrollable.scrollHeight > scrollable.clientHeight + 2 && Math.abs(e.deltaY) > Math.abs(e.deltaX)
          const canScrollX = scrollable.scrollWidth > scrollable.clientWidth + 2 && Math.abs(e.deltaX) > Math.abs(e.deltaY)
          if (canScrollY || canScrollX) return
        }
      }
      e.preventDefault()
      cancelAnimationFrame(animRef.current)
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? pane.clientHeight : 1
      if (e.ctrlKey || e.metaKey) {
        const rect = pane.getBoundingClientRect()
        zoomAt(vpRef.current.scale * Math.exp(-e.deltaY * unit * 0.008), e.clientX - rect.left, e.clientY - rect.top)
      } else if (e.shiftKey && !e.deltaX) {
        commitVp({ ...vpRef.current, x: vpRef.current.x - e.deltaY * unit })
      } else {
        commitVp({
          ...vpRef.current,
          x: vpRef.current.x - e.deltaX * unit,
          y: vpRef.current.y - e.deltaY * unit,
        })
      }
    }
    pane.addEventListener('wheel', onWheel, { passive: false })
    return () => pane.removeEventListener('wheel', onWheel)
  }, [zoomAt, commitVp])

  const startPan = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button === 2) return
    const isMiddle = e.button === 1
    const isEmptyBg = e.target === viewportRef.current || (e.target as HTMLElement).classList.contains('canvas-world')
    if (!isMiddle && !spaceDown && !isEmptyBg) return
    if (isEmptyBg) {
      onSelect(undefined)
      onStopEdit()
    }
    e.preventDefault()
    cancelAnimationFrame(animRef.current)
    const startX = e.clientX
    const startY = e.clientY
    const orig = vpRef.current
    const target = e.currentTarget
    target.setPointerCapture(e.pointerId)
    setPanning(true)

    const onMoveEvt = (ev: PointerEvent) => {
      const next = { ...orig, x: orig.x + (ev.clientX - startX), y: orig.y + (ev.clientY - startY) }
      vpRef.current = next
      setVp(next)
    }
    const onUpEvt = (ev: PointerEvent) => {
      target.releasePointerCapture(ev.pointerId)
      window.removeEventListener('pointermove', onMoveEvt)
      window.removeEventListener('pointerup', onUpEvt)
      window.removeEventListener('pointercancel', onUpEvt)
      setPanning(false)
      commitVp({ ...orig, x: orig.x + (ev.clientX - startX), y: orig.y + (ev.clientY - startY) })
    }
    window.addEventListener('pointermove', onMoveEvt)
    window.addEventListener('pointerup', onUpEvt)
    window.addEventListener('pointercancel', onUpEvt)
  }

  const clientToWorld = (clientX: number, clientY: number) => {
    const rect = viewportRef.current!.getBoundingClientRect()
    return {
      x: Math.round((clientX - rect.left - vpRef.current.x) / vpRef.current.scale),
      y: Math.round((clientY - rect.top - vpRef.current.y) / vpRef.current.scale),
    }
  }

  const gridSize = Math.max(12, 24 * vp.scale)

  return (
    <div
      ref={viewportRef}
      className={`free-canvas${panning ? ' panning' : ''}${spaceDown ? ' space-pan' : ''}`}
      style={{
        backgroundSize: `${gridSize}px ${gridSize}px`,
        backgroundPosition: `${vp.x}px ${vp.y}px`,
      }}
      onPointerDown={startPan}
      onDoubleClick={(e) => {
        if (e.target !== viewportRef.current && !(e.target as HTMLElement).classList.contains('canvas-world')) return
        const pt = clientToWorld(e.clientX, e.clientY)
        onCreateElementAt(pt.x - 180, pt.y - 40, 'note', { focusPrompt: true })
      }}
      onContextMenu={(e) => {
        if (e.target !== viewportRef.current && !(e.target as HTMLElement).classList.contains('canvas-world')) return
        e.preventDefault()
        const pt = clientToWorld(e.clientX, e.clientY)
        onCanvasContextMenu({ clientX: e.clientX, clientY: e.clientY, worldX: pt.x, worldY: pt.y })
      }}
    >
      <div
        className="canvas-world"
        style={{ transform: `translate(${vp.x}px, ${vp.y}px) scale(${vp.scale})` }}
      >
        {elements.map((el) => {
          const info = graph.get(el.id)
          const matchesTag =
            !filterTag ||
            info?.derivedTags.some((t) => t.toLowerCase() === filterTag.toLowerCase()) ||
            info?.tagTokens.some((t) => t.toLowerCase() === filterTag.toLowerCase()) ||
            el.title.toLowerCase() === filterTag.toLowerCase()
          return (
            <ElementCard
              key={el.id}
              boardId={boardId}
              element={el}
              graphInfo={info}
              elementsById={elementsById}
              questions={questions}
              scale={vp.scale}
              selected={selectedId === el.id}
              editing={editingId === el.id}
              autoFocusPrompt={autoFocusPromptId === el.id}
              hasConnection={hasConnection}
              justJumped={jumpedId === el.id}
              dimmed={Boolean(filterTag && !matchesTag)}
              aiBusy={busyElements.has(el.id)}
              canUndo={Object.hasOwn(undoMap, el.id)}
              onSelect={() => onSelect(el.id)}
              onBringToFront={() => onBringToFront(el.id)}
              onMove={(x, y, commit) => onMoveElement(el.id, x, y, commit)}
              onResize={(w, commit) => onResizeElement(el.id, w, commit)}
              onUpdate={(patch) => onUpdateElement(el.id, patch)}
              onStartEdit={() => onStartEdit(el.id)}
              onStopEdit={onStopEdit}
              onArchive={() => onArchiveElement(el.id)}
              onUndo={() => onUndoElement(el.id)}
              onRestoreSnapshot={(body) => onRestoreSnapshot(el.id, body)}
              onSubmitPrompt={(prompt) => onSubmitCardPrompt(el.id, prompt)}
              onJumpToElement={jumpTo}
              onActivateLink={onActivateLink}
              onContextMenu={onElementContextMenu}
              onOpenAiPrompt={(rect) => onOpenAiPrompt(el.id, rect)}
              onOpenExternal={onOpenExternal}
              onAttachFiles={(files) => onAttachFiles(el.id, files)}
              onPeekElement={(targetId, rect, rel) => onPeekElement(el.id, targetId, rect, rel)}
              onManageConnections={onManageConnections}
            />
          )
        })}
      </div>

      {/* Floating top-right canvas controls */}
      <div className="canvas-hud" role="toolbar" aria-label="Canvas controls" onPointerDown={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="hud-btn"
          title="Add a note element"
          onClick={() => {
            const pt = getCenterWorld()
            onCreateElementAt(pt.x, pt.y, 'note', { focusPrompt: true })
          }}
        >
          <Plus size={14} /> Note
        </button>
        <button
          type="button"
          className="hud-btn"
          title="Add a table / chart element"
          onClick={() => {
            const pt = getCenterWorld()
            onCreateElementAt(pt.x, pt.y, 'chart', { startEditing: true })
          }}
        >
          <Table2 size={14} /> Chart
        </button>
        {archivedCount > 0 && (
          <button
            type="button"
            className={`hud-btn archive-btn${archiveOpen ? ' active' : ''}`}
            aria-expanded={archiveOpen}
            aria-label={`Archived cards (${archivedCount})`}
            title="View and restore archived cards"
            onClick={onToggleArchive}
          >
            <Archive size={13} /> Archive ({archivedCount})
          </button>
        )}
        <span className="hud-sep" aria-hidden="true" />
        <button
          type="button"
          className="iconbtn"
          aria-label="Zoom out"
          title="Zoom out"
          disabled={vp.scale <= MIN_SCALE + 0.01}
          onClick={() => zoomAt(vp.scale / 1.25)}
        >
          <ZoomOut size={15} />
        </button>
        <button
          type="button"
          className="zoom-percent"
          aria-label="Zoom to 100%"
          title="Reset zoom to 100%"
          onClick={() => zoomAt(1)}
        >
          {Math.round(vp.scale * 100)}%
        </button>
        <button
          type="button"
          className="iconbtn"
          aria-label="Zoom in"
          title="Zoom in"
          disabled={vp.scale >= MAX_SCALE - 0.01}
          onClick={() => zoomAt(vp.scale * 1.25)}
        >
          <ZoomIn size={15} />
        </button>
        <button
          type="button"
          className="iconbtn"
          aria-label="Fit all elements"
          title="Fit all elements"
          onClick={fitAll}
        >
          <Scan size={15} />
        </button>
      </div>

      {/* Subtle hint chip at bottom-right */}
      <div className="canvas-legend" aria-label="Highlight legend" onPointerDown={(e) => e.stopPropagation()}>
        <span className="legend-item">
          <i className="swatch-blue" /> Element link
        </span>
        <span className="legend-item">
          <i className="swatch-violet" /> AI question
        </span>
        <span className="legend-hint">Double-click text or table cell to edit · Select card for AI bar · Double-click board to ask AI</span>
      </div>
    </div>
  )
}
