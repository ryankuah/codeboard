// The marks drawn on an image card: an SVG layer over the picture in its own pixel space, so the marks scale with the
// card and line up with the flattened PNG. Marks are made with the board's drawing tools (see canvas.tsx); this file
// only shows them and edits a text mark's words.
import React, { useEffect, useRef, useSyncExternalStore } from 'react'
import { arrowHeadSize, fromImageSpace } from '../core/images'
import type { DrawingShape } from '../core/model'
import { TEXT_LINE, arrowHead, smoothPath, textBox } from './drawing-export'

/** One mark as SVG, in the coordinates it's given. */
export function MarkSvg({ s }: { s: DrawingShape }) {
  const stroke = { stroke: s.color, strokeWidth: s.strokeWidth, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, fill: 'none' }
  if (s.kind === 'freehand' && s.points?.length) return <path d={smoothPath(s.points)} {...stroke} />
  if (s.kind === 'rect') return <rect x={s.x} y={s.y} width={Math.abs(s.w ?? 0)} height={Math.abs(s.h ?? 0)} {...stroke} />
  if (s.kind === 'ellipse') {
    return <ellipse cx={s.x + (s.w ?? 0) / 2} cy={s.y + (s.h ?? 0) / 2} rx={Math.abs(s.w ?? 0) / 2} ry={Math.abs(s.h ?? 0) / 2} {...stroke} />
  }
  if (s.kind === 'arrow' && s.points && s.points.length >= 2) {
    const p0 = s.points[0]
    const p1 = s.points[s.points.length - 1]
    return (
      <g {...stroke}>
        <line x1={p0.x} y1={p0.y} x2={p1.x} y2={p1.y} />
        <path d={arrowHead(p0, p1, arrowHeadSize(s.strokeWidth))} />
      </g>
    )
  }
  if (s.kind === 'text' && s.text) {
    const box = textBox(s)
    return (
      <text x={box.x} y={box.y} fill={s.color} fontSize={box.fontSize} fontWeight={500} dominantBaseline="hanging" fontFamily="-apple-system, BlinkMacSystemFont, sans-serif">
        {s.text.split('\n').map((line, i) => (
          <tspan key={i} x={box.x} dy={i ? box.fontSize * TEXT_LINE : 0}>
            {line}
          </tspan>
        ))}
      </text>
    )
  }
  return null
}

/** The marks over a picture whose natural size is width × height (marks are stored as fractions of it). */
export function AnnotationLayer({
  shapes,
  width,
  height,
  hideId,
  live,
}: {
  shapes: DrawingShape[]
  width: number
  height: number
  hideId?: string | null
  /** The mark being drawn right now (image space). */
  live?: DrawingShape | null
}) {
  const frame = { x: 0, y: 0, w: width, h: height }
  return (
    <svg className="image-marks" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${shapes.length} mark${shapes.length === 1 ? '' : 's'}`}>
      {shapes
        .filter((a) => a.id !== hideId)
        .map((a) => (
          <MarkSvg key={a.id} s={fromImageSpace(a, frame)} />
        ))}
      {live && <MarkSvg s={fromImageSpace(live, frame)} />}
    </svg>
  )
}

// ─── Shared state between the board's tools and the image cards ──────────────
// The tools live on the board (canvas.tsx) and the marks on the card, so a few tiny stores say which card is showing
// a mark being drawn, which text mark is being typed into, and which card's image editor is open.

function cardStore<T>() {
  let value: { cardId: string; value: T } | null = null
  const subs = new Set<() => void>()
  return {
    set(next: { cardId: string; value: T } | null) {
      value = next
      for (const f of subs) f()
    },
    get: () => value,
    use(cardId: string): T | null {
      return useSyncExternalStore(
        (f) => {
          subs.add(f)
          return () => subs.delete(f)
        },
        () => (value?.cardId === cardId ? value.value : null),
      )
    },
  }
}

const editingStore = cardStore<string>()
const liveStore = cardStore<DrawingShape>()
const editorStore = cardStore<true>()

/** Start (or stop, with null) typing into a text mark on an image card. */
export function editAnnotationText(next: { cardId: string; id: string } | null): void {
  editingStore.set(next && { cardId: next.cardId, value: next.id })
}
export const useEditingAnnotation = (cardId: string) => editingStore.use(cardId)

/** The mark being drawn over an image card (image space), shown on the card while the pointer is down. */
export function setLiveAnnotation(next: { cardId: string; shape: DrawingShape } | null): void {
  liveStore.set(next && { cardId: next.cardId, value: next.shape })
}
export const useLiveAnnotation = (cardId: string) => liveStore.use(cardId)

/** Open (or close) the crop / rotate / adjust editor for an image card. */
export function openImageEditor(cardId: string | null): void {
  editorStore.set(cardId ? { cardId, value: true } : null)
}
export const useImageEditorOpen = (cardId: string) => editorStore.use(cardId) === true

/** A text box over the picture where the text mark sits, sized like the mark. */
export function AnnotationTextEditor({
  shape,
  stageWidth,
  onCommit,
}: {
  /** The mark in image space. */
  shape: DrawingShape
  stageWidth: number
  onCommit(text: string): void
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const done = useRef(false)
  useEffect(() => {
    ref.current?.focus()
  }, [])
  const commit = () => {
    if (done.current) return
    done.current = true
    onCommit(ref.current?.value.trim() ?? '')
  }
  const fontSize = Math.max(10, (shape.fontSize ?? 0.05) * stageWidth)
  return (
    <textarea
      ref={ref}
      className="image-mark-text nodrag nokey"
      aria-label="Mark text"
      defaultValue={shape.text ?? ''}
      rows={1}
      style={{ left: `${shape.x * 100}%`, top: `${shape.y * 100}%`, fontSize, color: shape.color }}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape' || (e.key === 'Enter' && !e.shiftKey)) {
          e.preventDefault()
          commit()
        }
      }}
      onBlur={commit}
    />
  )
}
