import { useCallback, useEffect, useLayoutEffect, useState } from 'react'
import type { RefObject } from 'react'

export type Line = { key: string; from: string; to: string }
type Box = { left: number; right: number; y: number }

/** Connections of the selected node, drawn over the cards. Ends are the nearest drawn card or section. */
export function LinkLines({ lines, layout }: { lines: Line[]; layout: RefObject<HTMLDivElement | null> }) {
  const [paths, setPaths] = useState<string[]>([])
  const measure = useCallback(() => {
    const graph = layout.current
    if (!graph) return
    const scale = parseFloat(graph.style.zoom || '1')
    const origin = graph.getBoundingClientRect()
    const box = (id: string): Box | undefined => {
      const at = graph.querySelector('[data-node="' + CSS.escape(id) + '"]')
      const card = at?.closest('.treecard')
      if (!at || !card) return
      // A section keeps its own height on the card but shares the card's edges. Zoomed out it is hidden with the rest.
      const part = at.getBoundingClientRect()
      const row = part.height ? part : card.getBoundingClientRect()
      const edge = card.getBoundingClientRect()
      return {
        left: (edge.left - origin.left) / scale, right: (edge.right - origin.left) / scale,
        y: (row.top - origin.top) / scale + Math.min(row.height / scale / 2, 20),
      }
    }
    const next = lines.flatMap(({ from, to }) => {
      const a = box(from)
      const b = box(to)
      if (!a || !b) return []
      const forward = b.left > a.right
      const backward = b.right < a.left
      const [x1, x2] = forward ? [a.right, b.left] : backward ? [a.left, b.right] : [a.right, b.right]
      const reach = forward || backward ? Math.max(40, Math.abs(x2 - x1) / 2) : 46
      const out = backward ? -reach : reach
      const back = forward ? -reach : reach
      return `M${x1} ${a.y}C${x1 + out} ${a.y} ${x2 + back} ${b.y} ${x2} ${b.y}`
    })
    setPaths(old => old.length === next.length && old.every((d, i) => d === next[i]) ? old : next)
  }, [lines, layout])

  useLayoutEffect(measure)
  useEffect(() => {
    const graph = layout.current
    if (!graph) return
    const observer = new ResizeObserver(measure)
    observer.observe(graph)
    return () => observer.disconnect()
  }, [layout, measure])

  return <svg className="link-lines" aria-hidden="true">
    <defs><marker id="link-end" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L8 4L0 8Z" /></marker></defs>
    {paths.map((d, i) => <path key={i} className="link-line" d={d} markerEnd="url(#link-end)" />)}
  </svg>
}
