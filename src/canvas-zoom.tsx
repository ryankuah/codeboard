import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { Scan, ZoomIn, ZoomOut } from 'lucide-react'

const minimum = 0.25
const maximum = 1.5

export function CanvasZoom({ viewport, layout }: {
  viewport: RefObject<HTMLDivElement | null>
  layout: RefObject<HTMLDivElement | null>
}) {
  const scale = useRef(1)
  const [displayScale, setDisplayScale] = useState(1)
  const zoom = useCallback((requested: number, x?: number, y?: number) => {
    const pane = viewport.current
    const graph = layout.current
    if (!pane || !graph) return
    const next = Math.min(maximum, Math.max(minimum, requested))
    const ratio = next / scale.current
    const anchorX = x ?? pane.clientWidth / 2
    const anchorY = y ?? pane.clientHeight / 2
    const left = (pane.scrollLeft + anchorX) * ratio - anchorX
    const top = (pane.scrollTop + anchorY) * ratio - anchorY
    graph.style.zoom = String(next)
    pane.scrollTo(left, top)
    scale.current = next
    setDisplayScale(next)
  }, [layout, viewport])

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

  function fit() {
    const pane = viewport.current
    const graph = layout.current
    if (!pane || !graph) return
    zoom(Math.min(1, pane.clientWidth / graph.offsetWidth, pane.clientHeight / graph.offsetHeight))
    pane.scrollTo(0, 0)
  }
  return <div className="canvas-zoom" role="group" aria-label="Canvas zoom">
    <button className="iconbtn" aria-label="Zoom out" title="Zoom out" disabled={displayScale <= minimum} onClick={() => zoom(scale.current / 1.25)}><ZoomOut size={15} /></button>
    <button className="zoom-percent" aria-label="Zoom to 100%" title="Reset zoom" onClick={() => zoom(1)}>{Math.round(displayScale * 100)}%</button>
    <button className="iconbtn" aria-label="Zoom in" title="Zoom in" disabled={displayScale >= maximum} onClick={() => zoom(scale.current * 1.25)}><ZoomIn size={15} /></button>
    <button className="iconbtn" aria-label="Fit the tree" title="Fit the tree" onClick={fit}><Scan size={15} /></button>
  </div>
}
