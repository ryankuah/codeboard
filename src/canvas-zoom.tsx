import { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { Ref, RefObject } from 'react'
import { Scan, ZoomIn, ZoomOut } from 'lucide-react'

const minimum = 0.15
const maximum = 1.5
/** Below this, cards show only their titles. */
const overview = 0.5

export type ZoomHandle = { fit: (ids?: string[]) => void }

export function CanvasZoom({ viewport, layout, ref }: {
  viewport: RefObject<HTMLDivElement | null>
  layout: RefObject<HTMLDivElement | null>
  ref?: Ref<ZoomHandle>
}) {
  const scale = useRef(1)
  const [displayScale, setDisplayScale] = useState(1)

  const set = useCallback((next: number) => {
    const graph = layout.current!
    graph.style.zoom = String(next)
    graph.style.setProperty('--zoom', String(next))
    graph.classList.toggle('overview', next < overview)
    scale.current = next
    setDisplayScale(next)
  }, [layout])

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
    set(next)
    if (!anchor || !before) return
    const after = anchor.getBoundingClientRect()
    pane.scrollBy(
      after.left + (px - before.left) * after.width / before.width - px,
      after.top + (py - before.top) * after.height / before.height - py,
    )
  }, [layout, set, viewport])

  const fit = useCallback((ids?: string[]) => {
    const pane = viewport.current
    const graph = layout.current
    if (!pane || !graph) return
    const bounds = () => {
      const cards = ids
        ? ids.flatMap(id => graph.querySelector('[data-node="' + CSS.escape(id) + '"]')?.closest('.treecard') ?? [])
        : [...graph.querySelectorAll('.treecard')]
      const rects = cards.map(c => c.getBoundingClientRect())
      const left = Math.min(...rects.map(r => r.left)), right = Math.max(...rects.map(r => r.right))
      const top = Math.min(...rects.map(r => r.top)), bottom = Math.max(...rects.map(r => r.bottom))
      return { left, top, width: right - left, height: bottom - top }
    }
    if (!graph.querySelector('.treecard')) return
    const margin = 48
    // Measure the full cards first, then the titles if the full cards would be too small to read.
    for (const limit of [1, overview - 0.01]) {
      set(limit)
      const area = bounds()
      const scaled = limit * Math.min(1, (pane.clientWidth - margin) / area.width, (pane.clientHeight - margin) / area.height)
      if (limit < overview || scaled >= overview) { set(Math.max(minimum, scaled)); break }
    }
    const area = bounds()
    const view = pane.getBoundingClientRect()
    pane.scrollBy(area.left + area.width / 2 - view.left - pane.clientWidth / 2, area.top + area.height / 2 - view.top - pane.clientHeight / 2)
  }, [layout, set, viewport])

  useImperativeHandle(ref, () => ({ fit }), [fit])

  useEffect(() => {
    const pane = viewport.current
    if (!pane) return
    function wheel(event: WheelEvent) {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const rect = pane!.getBoundingClientRect()
      zoom(scale.current * Math.exp(-event.deltaY * 0.01), event.clientX - rect.left, event.clientY - rect.top)
    }
    pane.addEventListener('wheel', wheel, { passive: false })
    return () => pane.removeEventListener('wheel', wheel)
  }, [viewport, zoom])

  return <div className="canvas-zoom" role="group" aria-label="Canvas zoom">
    <button className="iconbtn" aria-label="Zoom out" title="Zoom out" disabled={displayScale <= minimum} onClick={() => zoom(scale.current / 1.25)}><ZoomOut size={15} /></button>
    <button className="zoom-percent" aria-label="Zoom to 100%" title="Reset zoom" onClick={() => zoom(1)}>{Math.round(displayScale * 100)}%</button>
    <button className="iconbtn" aria-label="Zoom in" title="Zoom in" disabled={displayScale >= maximum} onClick={() => zoom(scale.current * 1.25)}><ZoomIn size={15} /></button>
    <button className="iconbtn" aria-label="Fit the canvas" title="Fit the canvas" onClick={() => fit()}><Scan size={15} /></button>
  </div>
}
