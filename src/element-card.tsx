// Individual free-placement element card: draggable header, derived tags bar,
// selectable rich body (with tables/charts/links/Q&A), inline Markdown editor, and resize handle.
import React, { useEffect, useRef, useState } from 'react'
import {
  BarChart3,
  Check,
  FileText,
  GripVertical,
  Link2,
  Pencil,
  RotateCcw,
  Shapes,
  Sparkles,
  Table2,
  Tag,
  Trash2,
  Workflow,
} from 'lucide-react'
import type { CanvasElement, ElementGraphInfo, QuestionThread, SelectionTarget } from './canvas-model'
import { RichBody } from './rich-body'
import type { LinkActivation } from './rich-body'

export type ElementContextRequest = {
  elementId: string
  x: number
  y: number
  rect: DOMRect
  selection?: SelectionTarget
  clickedLink?: {
    anchorIndex?: number
    targetId?: string
    relationship?: string
    qaIds: string[]
    label: string
  }
}

function captureRenderedSelection(container: HTMLElement): SelectionTarget | undefined {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return undefined
  const range = sel.getRangeAt(0)
  if (!container.contains(range.commonAncestorContainer)) return undefined
  const text = sel.toString().trim()
  if (!text) return undefined

  // Check if the selection lies wholly inside an existing canvas link/question anchor.
  const startEl =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as HTMLElement)
      : range.startContainer.parentElement
  const endEl =
    range.endContainer.nodeType === Node.ELEMENT_NODE
      ? (range.endContainer as HTMLElement)
      : range.endContainer.parentElement
  const startAnchor = startEl?.closest<HTMLElement>('a[data-anchor-index]')
  const endAnchor = endEl?.closest<HTMLElement>('a[data-anchor-index]')
  if (startAnchor && startAnchor === endAnchor) {
    const idx = Number(startAnchor.dataset.anchorIndex)
    if (Number.isFinite(idx)) {
      return { mode: 'anchor', anchorIndex: idx, text }
    }
  }

  // Extract surrounding rendered text inside the closest block/cell to disambiguate duplicate phrases.
  const block = startEl?.closest('td, th, li, p, h1, h2, h3, h4, blockquote') ?? container
  let prefix = ''
  let suffix = ''
  try {
    const preRange = document.createRange()
    preRange.selectNodeContents(block)
    preRange.setEnd(range.startContainer, range.startOffset)
    prefix = preRange.toString().slice(-60)

    const postRange = document.createRange()
    postRange.selectNodeContents(block)
    postRange.setStart(range.endContainer, range.endOffset)
    suffix = postRange.toString().slice(0, 60)
  } catch {
    /* fallback to empty context */
  }
  return { mode: 'rendered', text, prefix, suffix }
}

function selectionBoundingRect(fallbackX: number, fallbackY: number): DOMRect {
  const sel = window.getSelection()
  if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
    const r = sel.getRangeAt(0).getBoundingClientRect()
    if (r.width > 0 || r.height > 0) return r
  }
  return new DOMRect(fallbackX, fallbackY, 1, 1)
}

export function ElementCard({
  boardId,
  element,
  graphInfo,
  elementsById,
  questions,
  scale,
  selected,
  editing,
  justJumped,
  dimmed,
  aiBusy,
  canUndo,
  onSelect,
  onBringToFront,
  onMove,
  onResize,
  onUpdate,
  onStartEdit,
  onStopEdit,
  onDelete,
  onUndo,
  onActivateLink,
  onContextMenu,
  onOpenAiPrompt,
  onOpenExternal,
  onAttachFiles,
  onPeekElement,
}: {
  boardId: string
  element: CanvasElement
  graphInfo?: ElementGraphInfo
  elementsById: Map<string, CanvasElement>
  questions: Record<string, QuestionThread>
  scale: number
  selected: boolean
  editing: boolean
  justJumped: boolean
  dimmed: boolean
  aiBusy: boolean
  canUndo: boolean
  onSelect: () => void
  onBringToFront: () => void
  onMove: (x: number, y: number, commit: boolean) => void
  onResize: (width: number, commit: boolean) => void
  onUpdate: (patch: Partial<Pick<CanvasElement, 'title' | 'body' | 'kind'>>) => void
  onStartEdit: () => void
  onStopEdit: () => void
  onDelete: () => void
  onUndo: () => void
  onActivateLink: (act: LinkActivation) => void
  onContextMenu: (req: ElementContextRequest) => void
  onOpenAiPrompt: (rect: DOMRect) => void
  onOpenExternal: (url: string) => void
  onAttachFiles: (files: File[]) => void
  onPeekElement: (targetId: string, rect: DOMRect, relationship?: string) => void
}) {
  const [dragging, setDragging] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [dropping, setDropping] = useState(false)
  const [renamingTitle, setRenamingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState(element.title)
  const cardRef = useRef<HTMLElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const savedSelRef = useRef<{ selection: SelectionTarget; rect: DOMRect; at: number } | null>(null)

  const snapshotSelection = () => {
    const container = bodyRef.current
    if (!container || editing) return
    const sel = captureRenderedSelection(container)
    if (sel) {
      savedSelRef.current = { selection: sel, rect: selectionBoundingRect(0, 0), at: Date.now() }
    }
  }

  useEffect(() => {
    setTitleDraft(element.title)
  }, [element.title])

  useEffect(() => {
    if (editing && textareaRef.current) {
      textareaRef.current.focus()
    }
  }, [editing])

  const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    if ((e.target as HTMLElement).closest('button, input, textarea, select')) return
    e.stopPropagation()
    onSelect()
    onBringToFront()
    const startX = e.clientX
    const startY = e.clientY
    const origX = element.x
    const origY = element.y
    const target = e.currentTarget
    target.setPointerCapture(e.pointerId)
    setDragging(true)

    const onMoveEvt = (ev: PointerEvent) => {
      const nx = Math.round(origX + (ev.clientX - startX) / scale)
      const ny = Math.round(origY + (ev.clientY - startY) / scale)
      onMove(nx, ny, false)
    }
    const onUpEvt = (ev: PointerEvent) => {
      target.releasePointerCapture(ev.pointerId)
      window.removeEventListener('pointermove', onMoveEvt)
      window.removeEventListener('pointerup', onUpEvt)
      window.removeEventListener('pointercancel', onUpEvt)
      setDragging(false)
      const nx = Math.round(origX + (ev.clientX - startX) / scale)
      const ny = Math.round(origY + (ev.clientY - startY) / scale)
      onMove(nx, ny, true)
    }
    window.addEventListener('pointermove', onMoveEvt)
    window.addEventListener('pointerup', onUpEvt)
    window.addEventListener('pointercancel', onUpEvt)
  }

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.stopPropagation()
    onSelect()
    onBringToFront()
    const startX = e.clientX
    const origW = element.width
    const target = e.currentTarget
    target.setPointerCapture(e.pointerId)
    setResizing(true)

    const clampW = (w: number) => Math.max(240, Math.min(1100, Math.round(w)))
    const onMoveEvt = (ev: PointerEvent) => {
      onResize(clampW(origW + (ev.clientX - startX) / scale), false)
    }
    const onUpEvt = (ev: PointerEvent) => {
      target.releasePointerCapture(ev.pointerId)
      window.removeEventListener('pointermove', onMoveEvt)
      window.removeEventListener('pointerup', onUpEvt)
      window.removeEventListener('pointercancel', onUpEvt)
      setResizing(false)
      onResize(clampW(origW + (ev.clientX - startX) / scale), true)
    }
    window.addEventListener('pointermove', onMoveEvt)
    window.addEventListener('pointerup', onUpEvt)
    window.addEventListener('pointercancel', onUpEvt)
  }

  const handleBodyContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    onSelect()

    if (editing && textareaRef.current) {
      const ta = textareaRef.current
      const start = ta.selectionStart ?? 0
      const end = ta.selectionEnd ?? 0
      const text = element.body.slice(start, end).trim()
      const selection: SelectionTarget | undefined =
        text && end > start ? { mode: 'range', start, end, text } : undefined
      onContextMenu({
        elementId: element.id,
        x: e.clientX,
        y: e.clientY,
        rect: new DOMRect(e.clientX, e.clientY, 1, 1),
        selection,
      })
      return
    }

    const container = bodyRef.current
    const liveSel = container ? captureRenderedSelection(container) : undefined
    const cached =
      !liveSel && savedSelRef.current && Date.now() - savedSelRef.current.at < 350
        ? savedSelRef.current
        : null
    savedSelRef.current = null
    const selection = liveSel ?? cached?.selection
    const clickedEl = (e.target as HTMLElement).closest<HTMLElement>('a[data-anchor-index]')
    let clickedLink: ElementContextRequest['clickedLink']
    if (!selection && clickedEl) {
      const idx = Number(clickedEl.dataset.anchorIndex)
      const label = clickedEl.textContent?.replace(/\?$/, '').trim() || ''
      const targetId = clickedEl.dataset.targetId || undefined
      const relationship = clickedEl.dataset.rel || undefined
      clickedLink = {
        anchorIndex: Number.isFinite(idx) ? idx : undefined,
        targetId,
        relationship,
        qaIds: [],
        label,
      }
    }
    const rect =
      clickedEl && !selection
        ? clickedEl.getBoundingClientRect()
        : liveSel
          ? selectionBoundingRect(e.clientX, e.clientY)
          : cached?.rect && (cached.rect.width > 0 || cached.rect.height > 0)
            ? cached.rect
            : new DOMRect(e.clientX, e.clientY, 1, 1)
    onContextMenu({
      elementId: element.id,
      x: e.clientX,
      y: e.clientY,
      rect,
      selection,
      clickedLink,
    })
  }

  const insertSnippet = (snippet: string) => {
    const ta = textareaRef.current
    if (!ta) {
      onUpdate({ body: (element.body ? element.body.trimEnd() + '\n\n' : '') + snippet })
      return
    }
    const start = ta.selectionStart ?? element.body.length
    const end = ta.selectionEnd ?? element.body.length
    const next = element.body.slice(0, start) + snippet + element.body.slice(end)
    onUpdate({ body: next })
    requestAnimationFrame(() => {
      ta.focus()
      const pos = start + snippet.length
      ta.setSelectionRange(pos, pos)
    })
  }

  const triggerLinkFromEditor = () => {
    const ta = textareaRef.current
    if (!ta) return
    const start = ta.selectionStart ?? 0
    const end = ta.selectionEnd ?? 0
    const text = element.body.slice(start, end).trim()
    const box = ta.getBoundingClientRect()
    onContextMenu({
      elementId: element.id,
      x: box.left + 80,
      y: box.top + 36,
      rect: new DOMRect(box.left + 80, box.top + 36, 1, 1),
      selection: text ? { mode: 'range', start, end, text } : undefined,
    })
  }

  const commitTitle = () => {
    const clean = titleDraft.trim()
    setRenamingTitle(false)
    if (clean && clean !== element.title) onUpdate({ title: clean })
    else setTitleDraft(element.title)
  }

  const KindIcon = element.kind === 'chart' ? Table2 : element.kind === 'concept' ? Shapes : FileText
  const derivedTags = graphInfo?.derivedTags ?? []
  const incoming = graphInfo?.incoming ?? []

  return (
    <article
      ref={cardRef}
      className={[
        'canvas-card',
        `kind-${element.kind || 'note'}`,
        selected ? 'selected' : '',
        editing ? 'editing' : '',
        dragging ? 'dragging' : '',
        resizing ? 'resizing' : '',
        justJumped ? 'just-jumped' : '',
        dimmed ? 'dimmed' : '',
        dropping ? 'dropping' : '',
        aiBusy ? 'ai-busy' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-element-id={element.id}
      aria-label={element.title}
      style={{
        left: element.x,
        top: element.y,
        width: element.width,
        zIndex: (element.z ?? 1) + (selected ? 20 : 0) + (dragging ? 100 : 0),
      }}
      onPointerDown={(e) => {
        e.stopPropagation()
        onSelect()
        onBringToFront()
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        e.stopPropagation()
        setDropping(true)
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={(e) => {
        const files = [...(e.dataTransfer.files ?? [])]
        setDropping(false)
        if (!files.length) return
        e.preventDefault()
        e.stopPropagation()
        onAttachFiles(files)
      }}
    >
      <header className="ccard-head" onPointerDown={startDrag} onContextMenu={handleBodyContextMenu}>
        <span className="ccard-grip" aria-hidden="true" title="Drag to move anywhere on canvas">
          <GripVertical size={13} />
        </span>
        <KindIcon size={14} className="ccard-kind-icon" />
        {renamingTitle ? (
          <input
            autoFocus
            className="ccard-title-input"
            aria-label="Element title"
            value={titleDraft}
            maxLength={100}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={commitTitle}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitTitle()
              if (e.key === 'Escape') {
                setTitleDraft(element.title)
                setRenamingTitle(false)
              }
            }}
          />
        ) : (
          <h2
            className="ccard-title"
            title="Double-click to rename · Drag header to move"
            onDoubleClick={(e) => {
              e.stopPropagation()
              setRenamingTitle(true)
            }}
          >
            {element.title}
          </h2>
        )}
        <div className="ccard-tools">
          {aiBusy && (
            <span className="ccard-ai-pill" title="AI is updating this element">
              <Sparkles size={11} className="spin" />
              AI…
            </span>
          )}
          {canUndo && !aiBusy && (
            <button
              type="button"
              className="iconbtn"
              title="Undo last AI edit"
              aria-label={`Undo AI edit on ${element.title}`}
              onClick={(e) => {
                e.stopPropagation()
                onUndo()
              }}
            >
              <RotateCcw size={13} />
            </button>
          )}
          <button
            type="button"
            className="iconbtn"
            title="Ask or edit with AI"
            aria-label={`AI prompt for ${element.title}`}
            onClick={(e) => {
              e.stopPropagation()
              onOpenAiPrompt(e.currentTarget.getBoundingClientRect())
            }}
          >
            <Sparkles size={13} />
          </button>
          <button
            type="button"
            className={`iconbtn${editing ? ' active' : ''}`}
            title={editing ? 'Finish editing (⌘Enter)' : 'Edit text'}
            aria-label={editing ? `Done editing ${element.title}` : `Edit ${element.title}`}
            onClick={(e) => {
              e.stopPropagation()
              if (editing) onStopEdit()
              else onStartEdit()
            }}
          >
            {editing ? <Check size={14} /> : <Pencil size={13} />}
          </button>
          <button
            type="button"
            className="iconbtn danger-hover"
            title="Delete element"
            aria-label={`Delete ${element.title}`}
            onClick={(e) => {
              e.stopPropagation()
              onDelete()
            }}
          >
            <Trash2 size={13} />
          </button>
        </div>
      </header>

      {(derivedTags.length > 0 || incoming.length > 0) && (
        <div className="ccard-tags" aria-label="Derived tags and relationships">
          {derivedTags.map((tag) => (
            <span key={tag} className="derived-tag" title={`Automatically tagged "${tag}" from incoming relationships`}>
              <Tag size={10} />
              {tag}
            </span>
          ))}
          {incoming.map((rel, idx) => (
            <button
              key={`${rel.fromId}-${rel.relationship || ''}-${idx}`}
              type="button"
              className="rel-chip"
              title={`Peek ${rel.fromTitle}${rel.relationship ? ` (${rel.relationship})` : ''}`}
              onClick={(e) => {
                e.stopPropagation()
                onPeekElement(rel.fromId, e.currentTarget.getBoundingClientRect(), rel.relationship)
              }}
            >
              {rel.relationship ? <em>{rel.relationship}</em> : <em>linked from</em>}
              <span>{rel.fromTitle}</span>
            </button>
          ))}
        </div>
      )}

      <div
        ref={bodyRef}
        className="ccard-body"
        onMouseDown={(e) => {
          if (e.button === 2) {
            // Preserve the active selection on macOS right before right-click contextmenu fires.
            savedSelRef.current = null
            snapshotSelection()
          } else {
            savedSelRef.current = null
          }
        }}
        onPointerDown={(e) => {
          // Allow free text selection inside the body without panning or dragging the card.
          e.stopPropagation()
          onSelect()
        }}
        onContextMenu={handleBodyContextMenu}
      >
        {editing ? (
          <div className="ccard-editor">
            <div className="ccard-editor-bar">
              <button
                type="button"
                title="Insert Markdown table"
                onClick={() => insertSnippet('\n| Column 1 | Column 2 |\n| --- | --- |\n| Item | Detail |\n')}
              >
                <Table2 size={12} /> Table
              </button>
              <button
                type="button"
                title="Insert timeline visual"
                onClick={() => insertSnippet('\n```timeline\nStep 1 | First milestone |\nStep 2 | Second milestone |\n```\n')}
              >
                <Workflow size={12} /> Timeline
              </button>
              <button
                type="button"
                title="Insert bar chart"
                onClick={() => insertSnippet('\n```bar\nCategory A | 8\nCategory B | 5\n```\n')}
              >
                <BarChart3 size={12} /> Bar chart
              </button>
              <button
                type="button"
                title="Highlight text and link to an element"
                onClick={triggerLinkFromEditor}
              >
                <Link2 size={12} /> Link
              </button>
              <button type="button" className="done-btn" onClick={onStopEdit}>
                <Check size={12} /> Done
              </button>
            </div>
            <textarea
              ref={textareaRef}
              className="ccard-textarea"
              aria-label={`Markdown content of ${element.title}`}
              value={element.body}
              rows={Math.min(26, Math.max(6, element.body.split('\n').length + 2))}
              placeholder="Write notes, tables, or ```timeline / ```bar / ```flow charts… Highlight text and right-click to link or ask AI."
              onChange={(e) => onUpdate({ body: e.target.value })}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault()
                  onStopEdit()
                }
                if (e.key === 'Escape') {
                  e.stopPropagation()
                  onStopEdit()
                }
              }}
            />
          </div>
        ) : (
          <div
            className="ccard-view"
            onDoubleClick={(e) => {
              if ((e.target as HTMLElement).closest('a, button, iframe')) return
              const sel = window.getSelection()
              if (sel && sel.toString().trim().length > 0) return
              onStartEdit()
            }}
          >
            {element.body.trim() ? (
              <RichBody
                boardId={boardId}
                elementId={element.id}
                body={element.body}
                elementsById={elementsById}
                questions={questions}
                onActivateLink={onActivateLink}
                onOpenExternal={onOpenExternal}
              />
            ) : (
              <button type="button" className="ccard-empty-hint" onClick={onStartEdit}>
                Click to write notes, tables, or charts…
              </button>
            )}
          </div>
        )}
      </div>

      <div
        className="ccard-resize"
        role="separator"
        aria-label={`Resize ${element.title}`}
        title="Drag to resize width"
        onPointerDown={startResize}
      />
    </article>
  )
}
