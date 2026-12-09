// React Flow drawing node & resizer for freehand/shape/text annotations on the board.
// Cards themselves render in CardStage so they never unmount/remount across canvas, sidebar, and viewport pickup.
import React, { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { NodeResizeControl, ResizeControlVariant } from '@xyflow/react'
import type { ControlLinePosition, ControlPosition, Node, NodeProps, OnResizeEnd, OnResizeStart } from '@xyflow/react'
import type { DrawingShape } from '../core/model'
import { focusSoon } from './chat'
import { arrowHead, drawingPad, smoothPath, TEXT_LINE, textBox } from './drawing-export'
import type { Bounds } from './drawing-export'

export type CardRect = { x?: number; y?: number; w: number; h?: number }

export type DrawingNodeData = {
  drawing: DrawingShape
  /** The shape's box on the board, padded for the stroke (the node's position and size). */
  box: Bounds
  editing: boolean
  /** Live text scale while a text drawing is being resized. */
  liveScale: number
  onEditText(id: string): void
  onCommitText(id: string, text: string): void
  onResizeEnd(id: string, rect: Bounds): void
}

export type CodeboardDrawingNode = Node<DrawingNodeData, 'drawingNode'>
export type CodeboardNode = CodeboardDrawingNode

const RESIZE_SIDES: ControlLinePosition[] = ['top', 'right', 'bottom', 'left']
const RESIZE_CORNERS: ControlPosition[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right']

export function BoardResizer({
  visible,
  minWidth,
  minHeight,
  keepAspectRatio = false,
  onResizeStart,
  onResizeEnd,
}: {
  visible: boolean
  minWidth: number
  minHeight: number
  keepAspectRatio?: boolean
  onResizeStart?: OnResizeStart
  onResizeEnd: OnResizeEnd
}) {
  if (!visible) return null
  const common = { minWidth, minHeight, keepAspectRatio, color: '#f2ab74', onResizeStart, onResizeEnd }
  const handles: ControlPosition[] = keepAspectRatio ? RESIZE_CORNERS : [...RESIZE_CORNERS, ...RESIZE_SIDES]
  return (
    <>
      {RESIZE_SIDES.map((p) => (
        <NodeResizeControl key={`line-${p}`} position={p} variant={ResizeControlVariant.Line} className="rf-resize-line" {...common} />
      ))}
      {handles.map((p) => (
        <NodeResizeControl key={p} position={p} className={`rf-resize-handle${p.includes('-') ? '' : ' side'}`} {...common} />
      ))}
    </>
  )
}

function DrawingText({ drawing, editing, scale, onCommit }: { drawing: DrawingShape; editing: boolean; scale: number; onCommit(text: string): void }) {
  const [draft, setDraft] = useState(drawing.text ?? '')
  const ref = useRef<HTMLTextAreaElement>(null)
  const fontSize = textBox(drawing).fontSize * scale
  const style = { fontSize, lineHeight: TEXT_LINE, color: drawing.color }

  useEffect(() => {
    if (!editing) return
    setDraft(drawing.text ?? '')
    return focusSoon(ref)
  }, [editing])

  const measureRef = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    const m = measureRef.current
    if (!el || !m) return
    el.style.width = `${Math.ceil(m.offsetWidth) + 2}px`
    el.style.height = `${Math.ceil(m.offsetHeight)}px`
  }, [draft, editing, fontSize])

  if (!editing) {
    return (
      <div className="draw-text" style={style}>
        {drawing.text}
      </div>
    )
  }
  return (
    <div className="draw-text-edit">
      <span ref={measureRef} className="draw-text draw-text-measure" style={style} aria-hidden="true">
        {`${draft}\u200b`}
        {draft.endsWith('\n') ? '\u200b' : ''}
        {draft ? '' : '\u00a0\u00a0'}
      </span>
      <textarea
        ref={ref}
        className="draw-text-input nodrag nowheel"
        aria-label="Board text"
        style={style}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => onCommit(draft)}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            onCommit(draft)
          } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            onCommit(draft)
          }
        }}
      />
    </div>
  )
}

export const DrawingNode = memo(function DrawingNode({ id, data, selected }: NodeProps<CodeboardDrawingNode>) {
  const { drawing, box, editing, liveScale, onEditText, onCommitText, onResizeEnd } = data
  const pad = drawingPad(drawing)
  const stroke = { stroke: drawing.color, strokeWidth: drawing.strokeWidth, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, fill: 'none' }
  const isText = drawing.kind === 'text'
  const head = drawing.kind === 'arrow' && drawing.points?.length === 2 ? arrowHead(drawing.points[0], drawing.points[1], drawing.strokeWidth) : ''
  const cls = 'draw-stroke'

  const finishResize: OnResizeEnd = (_e, p) => {
    if (isText) {
      onResizeEnd(id, { x: p.x, y: p.y, w: p.width, h: p.height })
      return
    }
    onResizeEnd(id, { x: p.x + pad, y: p.y + pad, w: Math.max(4, p.width - pad * 2), h: Math.max(4, p.height - pad * 2) })
  }

  return (
    <div
      className={`draw-node${isText ? ' draw-node-text' : ''}${selected ? ' selected' : ''}`}
      data-drawing-id={drawing.id}
      aria-label={`Drawing (${drawing.kind})`}
      onDoubleClick={
        isText
          ? (e) => {
              e.stopPropagation()
              onEditText(drawing.id)
            }
          : undefined
      }
    >
      <BoardResizer visible={selected && !editing} minWidth={isText ? 16 : pad * 2 + 12} minHeight={isText ? 16 : pad * 2 + 12} keepAspectRatio={isText} onResizeEnd={finishResize} />
      {isText ? (
        <DrawingText drawing={drawing} editing={editing} scale={liveScale} onCommit={(t) => onCommitText(drawing.id, t)} />
      ) : (
        <svg className="draw-svg" viewBox={`${box.x} ${box.y} ${box.w} ${box.h}`} preserveAspectRatio="none" overflow="visible">
          {drawing.kind === 'freehand' && drawing.points && <path d={smoothPath(drawing.points)} className={cls} {...stroke} />}
          {drawing.kind === 'rect' && (
            <rect x={drawing.x} y={drawing.y} width={Math.abs(drawing.w ?? 0)} height={Math.abs(drawing.h ?? 0)} rx={8} className={cls} {...stroke} />
          )}
          {drawing.kind === 'ellipse' && (
            <ellipse
              cx={drawing.x + (drawing.w ?? 0) / 2}
              cy={drawing.y + (drawing.h ?? 0) / 2}
              rx={Math.abs(drawing.w ?? 0) / 2}
              ry={Math.abs(drawing.h ?? 0) / 2}
              className={cls}
              {...stroke}
            />
          )}
          {drawing.kind === 'arrow' && drawing.points?.length === 2 && (
            <g className={cls} {...stroke}>
              <line x1={drawing.points[0].x} y1={drawing.points[0].y} x2={drawing.points[1].x} y2={drawing.points[1].y} />
              {head && <path d={head} />}
            </g>
          )}
        </svg>
      )}
    </div>
  )
})
