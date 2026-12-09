// Geometry, SVG path smoothing, hit-testing and PNG snapshot export for Excalidraw-style board drawings.
import type { DrawingShape } from '../core/model'

export type Bounds = { x: number; y: number; w: number; h: number }

export const TEXT_SIZE = 28
export const TEXT_LINE = 1.25

/** A text drawing's box and font size (older text drawings stored their baseline at 36px). */
export function textBox(s: DrawingShape): Bounds & { fontSize: number } {
  const fontSize = s.fontSize ?? 36
  const lines = (s.text || '').split('\n')
  const longest = Math.max(1, ...lines.map((l) => l.length))
  return {
    x: s.x,
    y: s.fontSize ? s.y : s.y - fontSize * 0.8,
    w: Math.max(fontSize, longest * fontSize * 0.58),
    h: Math.max(fontSize * TEXT_LINE, lines.length * fontSize * TEXT_LINE),
    fontSize,
  }
}

/** Room around a shape's stroke inside its board node (text has none). */
export function drawingPad(s: DrawingShape): number {
  return s.kind === 'text' ? 0 : Math.max(6, s.strokeWidth)
}

/** Scale a drawing from one box to another (used when it is resized on the board). */
export function transformShape(s: DrawingShape, from: Bounds, to: Bounds): Partial<DrawingShape> {
  const sx = from.w > 0 ? to.w / from.w : 1
  const sy = from.h > 0 ? to.h / from.h : 1
  const mapX = (x: number) => Math.round((to.x + (x - from.x) * sx) * 10) / 10
  const mapY = (y: number) => Math.round((to.y + (y - from.y) * sy) * 10) / 10
  if (s.kind === 'text') {
    const fontSize = Math.max(8, Math.round(textBox(s).fontSize * sy * 10) / 10)
    return { x: Math.round(to.x), y: Math.round(to.y), fontSize }
  }
  if (s.points?.length) {
    const points = s.points.map((p) => ({ x: mapX(p.x), y: mapY(p.y) }))
    return { points, x: points[0].x, y: points[0].y }
  }
  return { x: Math.round(to.x), y: Math.round(to.y), w: Math.round(to.w), h: Math.round(to.h) }
}

export function shapeBounds(s: DrawingShape): Bounds {
  if (s.kind === 'freehand' || s.kind === 'arrow') {
    const pts = s.points?.length ? s.points : [{ x: s.x, y: s.y }]
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const p of pts) {
      if (p.x < minX) minX = p.x
      if (p.y < minY) minY = p.y
      if (p.x > maxX) maxX = p.x
      if (p.y > maxY) maxY = p.y
    }
    return { x: minX, y: minY, w: Math.max(8, maxX - minX), h: Math.max(8, maxY - minY) }
  }
  if (s.kind === 'text') {
    const { x, y, w, h } = textBox(s)
    return { x, y, w, h }
  }
  const w = s.w ?? 0
  const h = s.h ?? 0
  return {
    x: w < 0 ? s.x + w : s.x,
    y: h < 0 ? s.y + h : s.y,
    w: Math.max(4, Math.abs(w)),
    h: Math.max(4, Math.abs(h)),
  }
}

export function rectsIntersect(a: Bounds, b: Bounds): boolean {
  return a.x <= b.x + b.w && a.x + a.w >= b.x && a.y <= b.y + b.h && a.y + a.h >= b.y
}

export function pointInShape(px: number, py: number, s: DrawingShape, pad = 10): boolean {
  const b = shapeBounds(s)
  return px >= b.x - pad && px <= b.x + b.w + pad && py >= b.y - pad && py <= b.y + b.h + pad
}

/** Smooth SVG path through freehand points using quadratic midpoint curves. */
export function smoothPath(points: { x: number; y: number }[]): string {
  if (!points.length) return ''
  if (points.length === 1) return `M ${points[0].x} ${points[0].y} L ${points[0].x + 0.5} ${points[0].y + 0.5}`
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`
  for (let i = 1; i < points.length - 1; i++) {
    const midX = (points[i].x + points[i + 1].x) / 2
    const midY = (points[i].y + points[i + 1].y) / 2
    d += ` Q ${points[i].x.toFixed(1)} ${points[i].y.toFixed(1)} ${midX.toFixed(1)} ${midY.toFixed(1)}`
  }
  const last = points[points.length - 1]
  d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`
  return d
}

/** Compute arrow head wings for a segment p0 -> p1. */
export function arrowHead(p0: { x: number; y: number }, p1: { x: number; y: number }, size = 12): string {
  const angle = Math.atan2(p1.y - p0.y, p1.x - p0.x)
  const a1 = angle - Math.PI / 6
  const a2 = angle + Math.PI / 6
  const x1 = p1.x - size * Math.cos(a1)
  const y1 = p1.y - size * Math.sin(a1)
  const x2 = p1.x - size * Math.cos(a2)
  const y2 = p1.y - size * Math.sin(a2)
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)}`
}

/** Rasterize a group of drawings to a PNG data URL + readable summary so agents can inspect sketches. */
export function exportDrawingsPng(shapes: DrawingShape[]): { dataUrl: string; summary: string } | null {
  if (!shapes.length) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const s of shapes) {
    const b = shapeBounds(s)
    minX = Math.min(minX, b.x)
    minY = Math.min(minY, b.y)
    maxX = Math.max(maxX, b.x + b.w)
    maxY = Math.max(maxY, b.y + b.h)
  }
  const pad = 28
  const width = Math.min(1800, Math.max(160, Math.ceil(maxX - minX + pad * 2)))
  const height = Math.min(1400, Math.max(120, Math.ceil(maxY - minY + pad * 2)))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  ctx.fillStyle = '#141517'
  ctx.fillRect(0, 0, width, height)
  ctx.translate(pad - minX, pad - minY)
  const labels = paintShapes(ctx, shapes)

  const counts: Record<string, number> = {}
  for (const s of shapes) counts[s.kind] = (counts[s.kind] ?? 0) + 1
  const parts = Object.entries(counts).map(([k, n]) => `${n} ${k}${n === 1 ? '' : 's'}`)
  const summary = `Drawing with ${parts.join(', ')}${labels.length ? `. Text labels: ${labels.map((l) => `"${l}"`).join(', ')}` : ''}.`
  return { dataUrl: canvas.toDataURL('image/png'), summary }
}

/**
 * Paint drawings onto a 2D canvas in their own coordinates: board sketches for agents, and an image card's marks when
 * they're flattened into the picture. Returns the text labels it drew.
 */
export function paintShapes(ctx: CanvasRenderingContext2D, shapes: DrawingShape[], headSize: (s: DrawingShape) => number = () => 12): string[] {
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  const labels: string[] = []
  for (const s of shapes) {
    ctx.strokeStyle = s.color
    ctx.fillStyle = s.color
    ctx.lineWidth = s.strokeWidth
    if (s.kind === 'freehand' && s.points?.length) {
      ctx.beginPath()
      ctx.moveTo(s.points[0].x, s.points[0].y)
      for (let i = 1; i < s.points.length; i++) ctx.lineTo(s.points[i].x, s.points[i].y)
      ctx.stroke()
    } else if (s.kind === 'rect') {
      const b = shapeBounds(s)
      ctx.strokeRect(b.x, b.y, b.w, b.h)
    } else if (s.kind === 'ellipse') {
      const b = shapeBounds(s)
      ctx.beginPath()
      ctx.ellipse(b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2, 0, 0, Math.PI * 2)
      ctx.stroke()
    } else if (s.kind === 'arrow' && s.points && s.points.length >= 2) {
      const p0 = s.points[0]
      const p1 = s.points[s.points.length - 1]
      ctx.beginPath()
      ctx.moveTo(p0.x, p0.y)
      ctx.lineTo(p1.x, p1.y)
      ctx.stroke()
      const angle = Math.atan2(p1.y - p0.y, p1.x - p0.x)
      const sz = headSize(s)
      ctx.beginPath()
      ctx.moveTo(p1.x - sz * Math.cos(angle - Math.PI / 6), p1.y - sz * Math.sin(angle - Math.PI / 6))
      ctx.lineTo(p1.x, p1.y)
      ctx.lineTo(p1.x - sz * Math.cos(angle + Math.PI / 6), p1.y - sz * Math.sin(angle + Math.PI / 6))
      ctx.stroke()
    } else if (s.kind === 'text' && s.text) {
      labels.push(s.text)
      const box = textBox(s)
      ctx.font = `500 ${box.fontSize}px -apple-system, BlinkMacSystemFont, sans-serif`
      ctx.textBaseline = 'top'
      s.text.split('\n').forEach((line, idx) => ctx.fillText(line, box.x, box.y + idx * box.fontSize * TEXT_LINE))
    }
  }
  return labels
}
