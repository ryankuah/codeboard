// Individual free-placement element card: draggable header, collapsible derived tags,
// direct in-place HTML/table/media/widget editor (double-click to edit), archive action,
// and docked bottom AI input bar with expandable prompt history when selected.
import React, { useEffect, useRef, useState } from 'react'
import {
  Archive,
  Trash2,
  Check,
  ChevronDown,
  ChevronUp,
  FileText,
  GripVertical,
  History,
  Loader2,
  Pencil,
  RotateCcw,
  Send,
  Shapes,
  Sparkles,
  Table2,
  Tag,
} from 'lucide-react'
import { classifyPromptIntent, formatRelativeAge, isEmptyElement } from './canvas-model'
import type { CanvasElement, ElementGraphInfo, QuestionThread, RelatedHighlight, SelectionTarget } from './canvas-model'
import { RichBody } from './rich-body'
import type { LinkActivation } from './rich-body'
import { RichEditor } from './rich-editor'
import { useWritingReveal } from './writing-reveal'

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
  related,
  writtenAt,
  bornAt,
  elementsById,
  questions,
  scale,
  selected,
  editing,
  autoFocusPrompt,
  hasConnection,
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
  onArchive,
  onUndo,
  onRestoreSnapshot,
  onSubmitPrompt,
  onJumpToElement,
  onActivateLink,
  onContextMenu,
  onOpenAiPrompt,
  onOpenExternal,
  onAttachFiles,
  onPeekElement,
  onManageConnections,
}: {
  boardId: string
  element: CanvasElement
  graphInfo?: ElementGraphInfo
  /** Set when another card is selected and links to/from this one. */
  related?: RelatedHighlight[]
  /** When the AI last wrote this card's body; drives the typing reveal. */
  writtenAt?: number
  /** When the AI created this card; drives a short pop-in. */
  bornAt?: number
  elementsById: Map<string, CanvasElement>
  questions: Record<string, QuestionThread>
  scale: number
  selected: boolean
  editing: boolean
  autoFocusPrompt?: boolean
  hasConnection: boolean
  justJumped: boolean
  dimmed: boolean
  aiBusy: boolean
  canUndo: boolean
  onSelect: () => void
  onBringToFront: () => void
  onMove: (x: number, y: number, commit: boolean) => void
  onResize: (width: number, commit: boolean) => void
  onUpdate: (patch: Partial<Pick<CanvasElement, 'title' | 'body' | 'kind'>>) => void
  onStartEdit: (coords?: { x: number; y: number }) => void
  onStopEdit: () => void
  onArchive: () => void
  onUndo: () => void
  onRestoreSnapshot: (body: string) => void
  onSubmitPrompt: (prompt: string) => void
  onJumpToElement: (targetId: string) => void
  onActivateLink: (act: LinkActivation) => void
  onContextMenu: (req: ElementContextRequest) => void
  onOpenAiPrompt: (rect: DOMRect) => void
  onOpenExternal: (url: string) => void
  onAttachFiles: (files: File[]) => void
  onPeekElement: (targetId: string, rect: DOMRect, relationship?: string) => void
  onManageConnections: () => void
}) {
  const [dragging, setDragging] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [dropping, setDropping] = useState(false)
  const [renamingTitle, setRenamingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState(element.title)
  const [tagsExpanded, setTagsExpanded] = useState(false)
  const [historyExpanded, setHistoryExpanded] = useState(false)
  const [promptDraft, setPromptDraft] = useState('')
  const [editCoords, setEditCoords] = useState<{ x: number; y: number } | undefined>(undefined)

  const cardRef = useRef<HTMLElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const promptInputRef = useRef<HTMLInputElement>(null)
  const viewRef = useRef<HTMLDivElement>(null)
  useWritingReveal(viewRef, editing ? undefined : writtenAt)
  const savedSelRef = useRef<{ selection: SelectionTarget; rect: DOMRect; at: number } | null>(null)

  const snapshotSelection = () => {
    const container = bodyRef.current
    if (!container) return
    const sel = captureRenderedSelection(container)
    if (sel) {
      savedSelRef.current = { selection: sel, rect: selectionBoundingRect(0, 0), at: Date.now() }
    }
  }

  useEffect(() => {
    setTitleDraft(element.title)
  }, [element.title])

  useEffect(() => {
    if (!editing) setEditCoords(undefined)
  }, [editing])

  // Questions answer in the history, so open it whenever one is asked.
  const latestPrompt = element.promptHistory?.at(-1)
  useEffect(() => {
    if (latestPrompt?.intent === 'question') setHistoryExpanded(true)
  }, [latestPrompt?.id, latestPrompt?.intent])

  useEffect(() => {
    if (selected && autoFocusPrompt && !editing) {
      window.setTimeout(() => promptInputRef.current?.focus(), 25)
    }
  }, [selected, autoFocusPrompt, editing])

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

    const clampW = (w: number) => Math.max(260, Math.min(1100, Math.round(w)))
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

  const commitTitle = () => {
    const clean = titleDraft.trim()
    setRenamingTitle(false)
    if (clean && clean !== element.title) onUpdate({ title: clean })
    else setTitleDraft(element.title)
  }

  const submitDockPrompt = (e: React.FormEvent) => {
    e.preventDefault()
    const clean = promptDraft.trim()
    if (!clean || aiBusy) return
    if (!hasConnection) {
      onManageConnections()
      return
    }
    setPromptDraft('')
    onSubmitPrompt(clean)
  }

  const justBorn = bornAt !== undefined && Date.now() - bornAt < 2500
  const KindIcon = element.kind === 'chart' ? Table2 : element.kind === 'concept' ? Shapes : FileText
  const derivedTags = graphInfo?.derivedTags ?? []
  const incoming = graphInfo?.incoming ?? []
  const tagCount = derivedTags.length + incoming.length
  const promptHistory = element.promptHistory ?? []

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
        related?.length && !selected ? 'related' : '',
        justBorn ? 'ai-born' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-element-id={element.id}
      aria-label={element.title}
      style={{
        left: element.x,
        top: element.y,
        width: element.width,
        zIndex: (element.z ?? 1) + (selected ? 25 : 0) + (dragging ? 100 : 0),
        ...(related?.length && !selected ? ({ '--rel-color': related[0].color } as React.CSSProperties) : {}),
        ...(justBorn ? ({ '--pop-delay': `${Math.max(0, bornAt! - Date.now())}ms` } as React.CSSProperties) : {}),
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
      {related?.length && !selected ? (
        <div className="ccard-rel-badges" aria-label={`Connected to the selected card`}>
          {related.map((r) => (
            <span
              key={`${r.direction}-${r.relationship}`}
              className={`ccard-rel-badge dir-${r.direction}`}
              style={{ '--rel-color': r.color } as React.CSSProperties}
              title={
                r.direction === 'out'
                  ? `The selected card links here as “${r.relationship}”`
                  : `This card links to the selected card as “${r.relationship}”`
              }
            >
              <i aria-hidden="true" />
              {r.direction === 'in' ? '← ' : ''}
              {r.relationship}
              {r.direction === 'out' ? ' →' : ''}
            </span>
          ))}
        </div>
      ) : null}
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
          {tagCount > 0 && (
            <button
              type="button"
              className={`tag-toggle-btn${tagsExpanded ? ' active' : ''}`}
              aria-expanded={tagsExpanded}
              aria-label={`Toggle tags for ${element.title}`}
              title={
                tagsExpanded
                  ? 'Hide tags & relationships'
                  : `Show ${derivedTags.length ? derivedTags.join(', ') : `${tagCount} relationships`}`
              }
              onClick={(e) => {
                e.stopPropagation()
                setTagsExpanded((v) => !v)
              }}
            >
              <Tag size={11} />
              <span>{derivedTags.length || incoming.length}</span>
            </button>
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
            title="Ask or edit with AI popover"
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
            title={editing ? 'Finish editing (⌘Enter)' : 'Edit directly in place'}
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
            title={isEmptyElement(element) ? 'Delete empty card' : 'Archive element'}
            aria-label={`Archive ${element.title}`}
            onClick={(e) => {
              e.stopPropagation()
              onArchive()
            }}
          >
            {isEmptyElement(element) ? <Trash2 size={13} /> : <Archive size={13} />}
          </button>
        </div>
      </header>

      {tagsExpanded && tagCount > 0 && (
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
            savedSelRef.current = null
            snapshotSelection()
          } else {
            savedSelRef.current = null
          }
        }}
        onPointerDown={(e) => {
          e.stopPropagation()
          onSelect()
        }}
        onContextMenu={handleBodyContextMenu}
      >
        {editing ? (
          <RichEditor
            boardId={boardId}
            elementId={element.id}
            elementTitle={element.title}
            body={element.body}
            elementsById={elementsById}
            initialCoords={editCoords}
            onChange={(nextHtml) => onUpdate({ body: nextHtml })}
            onDone={onStopEdit}
            onActivateLink={onActivateLink}
            onAttachFiles={onAttachFiles}
            onTriggerLink={(selectedText, rect) => {
              const container = bodyRef.current
              const renderedSel = container ? captureRenderedSelection(container) : undefined
              onContextMenu({
                elementId: element.id,
                x: rect.left,
                y: rect.top + rect.height,
                rect,
                selection:
                  renderedSel ??
                  (selectedText ? { mode: 'rendered', text: selectedText, prefix: '', suffix: '' } : undefined),
              })
            }}
          />
        ) : (
          <div
            ref={viewRef}
            className="ccard-view"
            onDoubleClick={(e) => {
              if ((e.target as HTMLElement).closest('a, button, iframe, video')) return
              e.stopPropagation()
              const coords = { x: e.clientX, y: e.clientY }
              setEditCoords(coords)
              onStartEdit(coords)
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
              <button
                type="button"
                className="ccard-empty-hint"
                onClick={(e) => {
                  e.stopPropagation()
                  onStartEdit()
                }}
              >
                Double-click to write directly, or ask AI below…
              </button>
            )}
          </div>
        )}
      </div>

      {selected && (
        <div
          className="ccard-ai-dock"
          aria-label={`AI workspace bar for ${element.title}`}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {promptHistory.length > 0 && (
            <div className="ccard-history-section">
              <button
                type="button"
                className="ccard-history-toggle"
                aria-expanded={historyExpanded}
                aria-label={`Toggle prompt history for ${element.title}`}
                onClick={() => setHistoryExpanded((v) => !v)}
              >
                <History size={11} />
                <span>
                  {promptHistory.length} previous {promptHistory.length === 1 ? 'prompt' : 'prompts'}
                </span>
                {historyExpanded ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
              </button>

              {historyExpanded && (
                <div className="ccard-prompt-history" role="list" aria-label={`Prompt history for ${element.title}`}>
                  {[...promptHistory].reverse().map((entry) => (
                    <div key={entry.id} role="listitem" className={`prompt-hist-item status-${entry.status}`}>
                      <div className="prompt-hist-top">
                        <span className="prompt-hist-text">“{entry.prompt}”</span>
                        <span className="prompt-hist-age">{formatRelativeAge(entry.at)}</span>
                      </div>
                      <div className="prompt-hist-meta">
                        {entry.status === 'pending' ? (
                          <span className="prompt-hist-summary">
                            <Loader2 size={11} className="spin" /> Working…
                          </span>
                        ) : entry.status === 'error' ? (
                          <span className="prompt-hist-err">{entry.error || 'Failed'}</span>
                        ) : entry.intent === 'question' && entry.answer ? null : (
                          <span className="prompt-hist-summary">{entry.summary}</span>
                        )}
                        {entry.status === 'done' && entry.previousBody !== undefined && (
                          <button
                            type="button"
                            className="linkish prompt-hist-undo"
                            title="Restore card content from before this prompt"
                            onClick={() => onRestoreSnapshot(entry.previousBody!)}
                          >
                            <RotateCcw size={10} /> Restore
                          </button>
                        )}
                      </div>
                      {entry.status === 'done' && entry.intent === 'question' && entry.answer && (
                        <div className="prompt-hist-answer">
                          <RichBody
                            boardId={boardId}
                            elementId={element.id}
                            body={entry.answer}
                            elementsById={elementsById}
                            questions={questions}
                            onActivateLink={onActivateLink}
                            onOpenExternal={onOpenExternal}
                          />
                        </div>
                      )}
                      {((entry.createdCards?.length ?? 0) > 0 || (entry.updatedCards?.length ?? 0) > 0) && (
                        <div className="prompt-hist-links">
                          {entry.createdCards?.map((c) => (
                            <button
                              key={`c-${c.id}`}
                              type="button"
                              className="chip"
                              onClick={() => onJumpToElement(c.id)}
                            >
                              + {c.title}
                            </button>
                          ))}
                          {entry.updatedCards?.map((c) => (
                            <button
                              key={`u-${c.id}`}
                              type="button"
                              className="chip"
                              onClick={() => onJumpToElement(c.id)}
                            >
                              ↻ {c.title}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <form className="ccard-ai-form" onSubmit={submitDockPrompt}>
            <Sparkles
              size={13}
              className={`${promptDraft.trim() && classifyPromptIntent(promptDraft) === 'edit' ? 'accent-orange' : 'accent-violet'}${aiBusy ? ' spin' : ''}`}
            />
            <input
              ref={promptInputRef}
              className="ccard-ai-input"
              aria-label={`AI prompt bar for ${element.title}`}
              disabled={aiBusy}
              placeholder={
                hasConnection
                  ? 'Ask about this card, or tell AI to change it…'
                  : 'Connect an AI agent to generate or edit this card…'
              }
              value={promptDraft}
              onChange={(e) => setPromptDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation()
                  e.currentTarget.blur()
                }
              }}
            />
            <button
              type="submit"
              className="ccard-ai-send"
              disabled={aiBusy || (!promptDraft.trim() && hasConnection)}
              aria-label={`Run AI prompt on ${element.title}`}
              title={
                !hasConnection
                  ? 'Connect AI provider'
                  : promptDraft.trim() && classifyPromptIntent(promptDraft) === 'question'
                    ? 'Ask (answers below, card unchanged)'
                    : 'Send prompt (Enter)'
              }
            >
              {aiBusy ? <Loader2 size={12} className="spin" /> : <Send size={12} />}
            </button>
          </form>
        </div>
      )}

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
