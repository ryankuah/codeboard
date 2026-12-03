import { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { Ref, RefObject } from 'react'
import { Scan, ZoomIn, ZoomOut } from 'lucide-react'

const minimum = 0.15
const maximum = 1.5
/** Below this, cards show only their titles. */
const overview = 0.5
/** Hidden scroll room on each side of the board, matching .plan-layout and .plan-room in style.css. */
const ROOM = 100000

export type ZoomHandle = {
  /** Fit these cards (or everything) on screen. */
  fit: (ids?: string[]) => void
  /** Move the canvas by a distance on screen. */
  pan: (dx: number, dy: number) => void
  /** Centre an element on screen. */
  show: (el: Element) => void
}

/**
 * A free canvas: the layout is moved and scaled inside a fixed viewport, with no scroll edges.
 * Scrolling pans, pinching or ⌘/Ctrl-scrolling zooms at the pointer.
 */
export function CanvasZoom({ viewport, layout, ref }: {
  viewport: RefObject<HTMLDivElement | null>
  layout: RefObject<HTMLDivElement | null>
  ref?: Ref<ZoomHandle>
}) {
  const camera = useRef({ x: 0, y: 0, scale: 1 })
  const [displayScale, setDisplayScale] = useState(1)

  const place = useCallback(() => {
    const graph = layout.current
    if (!graph) return
    const { x, y, scale } = camera.current
    graph.style.transform = `translate(${x}px, ${y}px) scale(${scale})`
    graph.style.setProperty('--zoom', String(scale))
    graph.classList.toggle('overview', scale < overview)
  }, [layout])

  const setScale = useCallback((next: number) => {
    camera.current.scale = next
    place()
    setDisplayScale(next)
  }, [place])

  const pan = useCallback((dx: number, dy: number) => {
    camera.current.x += dx
    camera.current.y += dy
    place()
  }, [place])

  const zoom = useCallback((requested: number, x?: number, y?: number) => {
    const pane = viewport.current
    const graph = layout.current
    if (!pane || !graph) return
    const next = Math.min(maximum, Math.max(minimum, requested))
    const view = pane.getBoundingClientRect()
    const px = view.left + (x ?? pane.clientWidth / 2)
    const py = view.top + (y ?? pane.clientHeight / 2)
    // Card heights change in the overview, so hold the nearest card in place instead of a coordinate.
    let anchor: Element | undefined
    let nearest = Infinity
    for (const card of graph.querySelectorAll('.treecard')) {
      const r = card.getBoundingClientRect()
      const distance = Math.hypot(Math.max(r.left - px, 0, px - r.right), Math.max(r.top - py, 0, py - r.bottom))
      if (distance < nearest) { nearest = distance; anchor = card }
    }
    const before = anchor?.getBoundingClientRect()
    const old = camera.current.scale
    if (!anchor || !before) {
      camera.current.x = px - view.left - (px - view.left - camera.current.x) * next / old
      camera.current.y = py - view.top - (py - view.top - camera.current.y) * next / old
      setScale(next)
      return
    }
    setScale(next)
    const after = anchor.getBoundingClientRect()
    pan(px - (after.left + (px - before.left) * after.width / before.width), py - (after.top + (py - before.top) * after.height / before.height))
  }, [layout, pan, setScale, viewport])

  const show = useCallback((el: Element) => {
    const pane = viewport.current
    if (!pane) return
    const view = pane.getBoundingClientRect()
    const box = el.getBoundingClientRect()
    // A card taller than the screen shows its top.
    pan(view.left + view.width / 2 - (box.left + box.width / 2),
      box.height > view.height - 48 ? view.top + 24 - box.top : view.top + view.height / 2 - (box.top + box.height / 2))
  }, [pan, viewport])

  const fit = useCallback((ids?: string[]) => {
    const pane = viewport.current
    const graph = layout.current
    if (!pane || !graph || !graph.querySelector('.treecard')) return
    const bounds = () => {
      const cards = ids
        ? ids.flatMap(id => graph.querySelector('[data-node="' + CSS.escape(id) + '"]')?.closest('.treecard') ?? [])
        : [...graph.querySelectorAll('.treecard')]
      const rects = cards.map(c => c.getBoundingClientRect())
      const left = Math.min(...rects.map(r => r.left)), right = Math.max(...rects.map(r => r.right))
      const top = Math.min(...rects.map(r => r.top)), bottom = Math.max(...rects.map(r => r.bottom))
      return { left, top, width: right - left, height: bottom - top }
    }
    const margin = 48
    // Measure the full cards first, then the titles if the full cards would be too small to read.
    for (const limit of [1, overview - 0.01]) {
      setScale(limit)
      const area = bounds()
      const scaled = limit * Math.min(1, (pane.clientWidth - margin) / area.width, (pane.clientHeight - margin) / area.height)
      if (limit < overview || scaled >= overview) { setScale(Math.max(minimum, scaled)); break }
    }
    const area = bounds()
    const view = pane.getBoundingClientRect()
    pan(view.left + pane.clientWidth / 2 - (area.left + area.width / 2), view.top + pane.clientHeight / 2 - (area.top + area.height / 2))
  }, [layout, pan, setScale, viewport])

  useImperativeHandle(ref, () => ({ fit, pan, show }), [fit, pan, show])

  useEffect(() => {
    const pane = viewport.current
    if (!pane) return
    function wheel(event: WheelEvent) {
      event.preventDefault()
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? pane!.clientHeight : 1
      if (event.ctrlKey || event.metaKey) {
        const rect = pane!.getBoundingClientRect()
        zoom(camera.current.scale * Math.exp(-event.deltaY * unit * 0.01), event.clientX - rect.left, event.clientY - rect.top)
      } else if (event.shiftKey && !event.deltaX) pan(-event.deltaY * unit, 0)
      else pan(-event.deltaX * unit, -event.deltaY * unit)
    }
    // The viewport hides a large scroll range around the board. Anything that scrolls it, such as focus or
    // scrolling an element into view, becomes a pan and the range is centred again.
    pane.scrollTo(ROOM, ROOM)
    function scrolled() {
      const dx = pane!.scrollLeft - ROOM, dy = pane!.scrollTop - ROOM
      if (!dx && !dy) return
      pane!.scrollTo(ROOM, ROOM)
      pan(-dx, -dy)
    }
    pane.addEventListener('wheel', wheel, { passive: false })
    pane.addEventListener('scroll', scrolled)
    return () => {
      pane.removeEventListener('wheel', wheel)
      pane.removeEventListener('scroll', scrolled)
    }
  }, [viewport, zoom, pan])

  return <div className="canvas-zoom" role="group" aria-label="Canvas zoom">
    <button className="iconbtn" aria-label="Zoom out" title="Zoom out" disabled={displayScale <= minimum} onClick={() => zoom(camera.current.scale / 1.25)}><ZoomOut size={15} /></button>
    <button className="zoom-percent" aria-label="Zoom to 100%" title="Reset zoom" onClick={() => zoom(1)}>{Math.round(displayScale * 100)}%</button>
    <button className="iconbtn" aria-label="Zoom in" title="Zoom in" disabled={displayScale >= maximum} onClick={() => zoom(camera.current.scale * 1.25)}><ZoomIn size={15} /></button>
    <button className="iconbtn" aria-label="Fit the canvas" title="Fit the canvas" onClick={() => fit()}><Scan size={15} /></button>
  </div>
}
