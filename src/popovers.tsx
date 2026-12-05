// Floating UI overlays:
// 1. Context menu (Link to element, Ask AI, Edit with AI, etc.)
// 2. Link picker (choose existing element or create new + optional relationship)
// 3. Movable, closable floating link/Q&A windows (PeekWindow — stays open until closed, draggable anywhere)
// 4. Inline AI agent prompt box (Ask question vs Edit element)
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArchiveRestore,
  ArrowUpRight,
  Check,
  Copy,
  GripVertical,
  Link2,
  Loader2,
  MessageCircleQuestion,
  Pencil,
  Plus,
  Send,
  Sparkles,
  Tag,
  Trash2,
  Unlink,
  Wand2,
  X,
} from 'lucide-react'
import type { CanvasElement, ElementGraphInfo, QuestionThread } from './canvas-model'
import { RichBody } from './rich-body'
import type { LinkActivation } from './rich-body'
import { RichEditor } from './rich-editor'

export function clampWindowPosition(
  anchor: { x: number; y: number; width?: number; height?: number },
  boxWidth: number,
  boxHeight: number,
  preferSide: 'beside' | 'below' = 'beside',
): { left: number; top: number } {
  const pad = 14
  const vw = window.innerWidth
  const vh = window.innerHeight
  const aw = anchor.width ?? 0
  const ah = anchor.height ?? 0

  let left: number
  let top: number
  if (preferSide === 'beside') {
    const rightSpace = vw - (anchor.x + aw) - pad
    const leftSpace = anchor.x - pad
    if (rightSpace >= boxWidth) {
      left = anchor.x + aw + 12
      top = anchor.y - 12
    } else if (leftSpace >= boxWidth) {
      left = anchor.x - boxWidth - 12
      top = anchor.y - 12
    } else {
      left = anchor.x
      top = anchor.y + ah + 10
    }
  } else {
    left = anchor.x
    top = anchor.y + ah + 6
  }

  left = Math.max(pad, Math.min(vw - boxWidth - pad, left))
  top = Math.max(pad, Math.min(vh - boxHeight - pad, top))
  return { left, top }
}

function useAnchoredStyle(
  anchor: { x: number; y: number; width?: number; height?: number },
  preferSide: 'beside' | 'below',
  ref: React.RefObject<HTMLDivElement | null>,
) {
  const [pos, setPos] = useState<{ left: number; top: number }>(() =>
    clampWindowPosition(anchor, 360, 260, preferSide),
  )

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    setPos(clampWindowPosition(anchor, r.width || 360, r.height || 260, preferSide))
  }, [anchor.x, anchor.y, anchor.width, anchor.height, preferSide, ref])

  return pos
}

// ─── 1. Context Menu ────────────────────────────────────────────────────────

export type ContextMenuItem = {
  id: string
  label: string
  hint?: string
  icon?: React.ReactNode
  danger?: boolean
  dividerBefore?: boolean
  onSelect: () => void
}

export function ContextMenu({
  x,
  y,
  quote,
  items,
  onClose,
}: {
  x: number
  y: number
  quote?: string
  items: ContextMenuItem[]
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const pos = useAnchoredStyle({ x, y }, 'below', ref)

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  return (
    <div
      ref={ref}
      className="ctx-menu"
      role="menu"
      aria-label="Canvas actions"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {quote && (
        <div className="ctx-quote" title={quote}>
          “{quote.length > 48 ? quote.slice(0, 48) + '…' : quote}”
        </div>
      )}
      {items.map((item) => (
        <React.Fragment key={item.id}>
          {item.dividerBefore && <div className="ctx-sep" role="separator" />}
          <button
            type="button"
            role="menuitem"
            className={`ctx-item${item.danger ? ' danger' : ''}`}
            onClick={() => {
              onClose()
              item.onSelect()
            }}
          >
            <span className="ctx-item-icon">{item.icon}</span>
            <span className="ctx-item-label">{item.label}</span>
            {item.hint && <small className="ctx-item-hint">{item.hint}</small>}
          </button>
        </React.Fragment>
      ))}
    </div>
  )
}

// ─── 2. Link Picker Popover ─────────────────────────────────────────────────

export function LinkPickerPopover({
  anchor,
  selectedText,
  sourceElementId,
  initialTargetId,
  initialRelationship,
  elements,
  graph,
  relationships,
  onConfirm,
  onCreateAndLink,
  onClose,
}: {
  anchor: { x: number; y: number; width?: number; height?: number }
  selectedText: string
  sourceElementId: string
  initialTargetId?: string
  initialRelationship?: string
  elements: CanvasElement[]
  graph: Map<string, ElementGraphInfo>
  relationships: string[]
  onConfirm: (targetId: string, relationship: string) => void
  onCreateAndLink: (title: string, relationship: string) => void
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const pos = useAnchoredStyle(anchor, 'beside', ref)
  const [query, setQuery] = useState('')
  const [relationship, setRelationship] = useState(initialRelationship ?? '')
  const [pickedId, setPickedId] = useState(initialTargetId ?? '')

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase()
    return elements
      .filter((e) => e.id !== sourceElementId)
      .filter((e) => {
        if (!q) return true
        const tags = (graph.get(e.id)?.derivedTags ?? []).join(' ').toLowerCase()
        return e.title.toLowerCase().includes(q) || e.id.toLowerCase().includes(q) || tags.includes(q)
      })
  }, [elements, sourceElementId, query, graph])

  const createTitle = query.trim() || selectedText.trim() || 'New element'

  return (
    <div
      ref={ref}
      className="popover link-picker"
      role="dialog"
      aria-label="Link to element"
      style={{ left: pos.left, top: pos.top }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="popover-head">
        <span className="popover-title">
          <Link2 size={14} className="accent-blue" />
          Link “{selectedText.length > 34 ? selectedText.slice(0, 34) + '…' : selectedText}”
        </span>
        <button type="button" className="iconbtn" aria-label="Close link picker" onClick={onClose}>
          <X size={15} />
        </button>
      </div>

      <div className="picker-section">
        <label className="picker-label" htmlFor="rel-input">
          Relationship <small>(optional — tags the target element)</small>
        </label>
        <input
          id="rel-input"
          className="picker-input"
          placeholder="e.g. part of, is a, leads to…"
          value={relationship}
          onChange={(e) => setRelationship(e.target.value)}
        />
        <div className="picker-chips">
          {relationships.slice(0, 8).map((rel) => (
            <button
              key={rel}
              type="button"
              className={`chip${relationship.trim().toLowerCase() === rel.toLowerCase() ? ' on' : ''}`}
              onClick={() => setRelationship(relationship.trim().toLowerCase() === rel.toLowerCase() ? '' : rel)}
            >
              {rel}
            </button>
          ))}
        </div>
      </div>

      <div className="picker-section">
        <label className="picker-label" htmlFor="target-search">
          Target element
        </label>
        <input
          id="target-search"
          autoFocus
          className="picker-input"
          placeholder="Search elements or type new name…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              if (pickedId) onConfirm(pickedId, relationship)
              else if (candidates.length === 1) onConfirm(candidates[0].id, relationship)
              else if (createTitle) onCreateAndLink(createTitle, relationship)
            }
          }}
        />
        <div className="picker-list" role="listbox" aria-label="Board elements">
          {candidates.map((el) => {
            const tags = graph.get(el.id)?.derivedTags ?? []
            const active = pickedId === el.id
            return (
              <button
                key={el.id}
                type="button"
                role="option"
                aria-selected={active}
                className={`picker-row${active ? ' on' : ''}`}
                onClick={() => {
                  setPickedId(el.id)
                  onConfirm(el.id, relationship)
                }}
              >
                <span className="picker-row-title">{el.title}</span>
                {tags.length > 0 && <span className="picker-row-tag">{tags[0]}</span>}
              </button>
            )
          })}
          {!candidates.length && <p className="picker-empty">No matching element yet.</p>}
        </div>
      </div>

      <div className="picker-foot">
        <button
          type="button"
          className="action secondary"
          onClick={() => onCreateAndLink(createTitle, relationship)}
        >
          <Plus size={13} />
          Create “{createTitle.length > 26 ? createTitle.slice(0, 26) + '…' : createTitle}” &amp; link
        </button>
      </div>
    </div>
  )
}

// ─── 3. Movable, Closable Link & Q&A Window ─────────────────────────────────

export type PeekWindowState = {
  id: string
  sourceElementId: string
  anchorIndex?: number
  label: string
  targetId?: string
  relationship?: string
  qaIds: string[]
  x: number
  y: number
  width: number
  z: number
}

export function PeekWindow({
  boardId,
  win,
  elementsById,
  graph,
  questions,
  hasConnection,
  onFocus,
  onMove,
  onResize,
  onClose,
  onJump,
  onRestoreArchived,
  onUpdateElement,
  onNestedActivate,
  onAskFollowUp,
  onAttachQuestion,
  onEditLink,
  onUnlink,
  onRemoveQuestion,
  onInsertAnswer,
  onOpenExternal,
  onManageConnections,
}: {
  boardId: string
  win: PeekWindowState
  elementsById: Map<string, CanvasElement>
  graph: Map<string, ElementGraphInfo>
  questions: Record<string, QuestionThread>
  hasConnection: boolean
  onFocus: () => void
  onMove: (x: number, y: number) => void
  onResize: (width: number) => void
  onClose: () => void
  onJump: (targetId: string) => void
  onRestoreArchived?: (targetId: string) => void
  onUpdateElement: (id: string, patch: Partial<Pick<CanvasElement, 'title' | 'body'>>) => void
  onNestedActivate: (act: LinkActivation) => void
  onAskFollowUp: (qaId: string, text: string) => void
  onAttachQuestion: (rect: DOMRect) => void
  onEditLink: (rect: DOMRect) => void
  onUnlink: () => void
  onRemoveQuestion: (qaId: string) => void
  onInsertAnswer: (sourceElementId: string, answerText: string) => void
  onOpenExternal: (url: string) => void
  onManageConnections: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [editingCopy, setEditingCopy] = useState(false)
  const [tagsExpanded, setTagsExpanded] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [followUp, setFollowUp] = useState('')
  const [copiedId, setCopiedId] = useState('')

  useEffect(() => {
    setEditingCopy(false)
    setTagsExpanded(false)
  }, [win.targetId])

  const startWindowDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    if ((e.target as HTMLElement).closest('button, input, textarea, select, a')) return
    e.preventDefault()
    e.stopPropagation()
    onFocus()
    const startX = e.clientX
    const startY = e.clientY
    const origX = win.x
    const origY = win.y
    const target = e.currentTarget
    target.setPointerCapture(e.pointerId)
    setDragging(true)

    const clampX = (nx: number) => Math.max(8, Math.min(window.innerWidth - 140, Math.round(nx)))
    const clampY = (ny: number) => Math.max(8, Math.min(window.innerHeight - 48, Math.round(ny)))

    const onMoveEvt = (ev: PointerEvent) => {
      onMove(clampX(origX + (ev.clientX - startX)), clampY(origY + (ev.clientY - startY)))
    }
    const onUpEvt = (ev: PointerEvent) => {
      target.releasePointerCapture(ev.pointerId)
      window.removeEventListener('pointermove', onMoveEvt)
      window.removeEventListener('pointerup', onUpEvt)
      window.removeEventListener('pointercancel', onUpEvt)
      setDragging(false)
      onMove(clampX(origX + (ev.clientX - startX)), clampY(origY + (ev.clientY - startY)))
    }
    window.addEventListener('pointermove', onMoveEvt)
    window.addEventListener('pointerup', onUpEvt)
    window.addEventListener('pointercancel', onUpEvt)
  }

  const startWindowResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    onFocus()
    const startX = e.clientX
    const origW = win.width
    const target = e.currentTarget
    target.setPointerCapture(e.pointerId)
    setResizing(true)

    const clampW = (w: number) => Math.max(320, Math.min(760, Math.round(w)))
    const onMoveEvt = (ev: PointerEvent) => onResize(clampW(origW + (ev.clientX - startX)))
    const onUpEvt = (ev: PointerEvent) => {
      target.releasePointerCapture(ev.pointerId)
      window.removeEventListener('pointermove', onMoveEvt)
      window.removeEventListener('pointerup', onUpEvt)
      window.removeEventListener('pointercancel', onUpEvt)
      setResizing(false)
      onResize(clampW(origW + (ev.clientX - startX)))
    }
    window.addEventListener('pointermove', onMoveEvt)
    window.addEventListener('pointerup', onUpEvt)
    window.addEventListener('pointercancel', onUpEvt)
  }

  const targetEl = win.targetId ? elementsById.get(win.targetId) : undefined
  const targetGraph = targetEl ? graph.get(targetEl.id) : undefined
  const qaThreads = win.qaIds.map((id) => questions[id]).filter(Boolean)
  const activeQa = qaThreads[qaThreads.length - 1]
  const windowRect = () => ref.current?.getBoundingClientRect() ?? new DOMRect(win.x, win.y, win.width, 40)

  return (
    <div
      ref={ref}
      className={[
        'popover peek-popover peek-window',
        targetEl && qaThreads.length ? 'has-both' : qaThreads.length ? 'qa-only' : '',
        dragging ? 'dragging' : '',
        resizing ? 'resizing' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      role="dialog"
      data-peek-window={win.id}
      aria-label={targetEl ? `Preview of ${targetEl.title}` : `AI Q&A for ${win.label}`}
      style={{ left: win.x, top: win.y, width: win.width, zIndex: 100 + win.z }}
      onPointerDown={(e) => {
        e.stopPropagation()
        onFocus()
      }}
      onWheel={(e) => e.stopPropagation()}
    >
      {targetEl && (
        <div className="peek-element-pane">
          <div
            className="popover-head peek-head peek-drag-bar"
            title="Drag header to move window"
            onPointerDown={startWindowDrag}
          >
            <div className="peek-title-wrap">
              <span className="ccard-grip" aria-hidden="true">
                <GripVertical size={13} />
              </span>
              <strong className="peek-title">{targetEl.title}</strong>
              {targetEl.archived && <span className="peek-rel-badge archived">Archived</span>}
              {win.relationship && <span className="peek-rel-badge">{win.relationship}</span>}
            </div>
            <div className="peek-head-actions">
              {(targetGraph?.derivedTags.length ?? 0) + (targetGraph?.incoming.length ?? 0) > 0 && (
                <button
                  type="button"
                  className={`tag-toggle-btn${tagsExpanded ? ' active' : ''}`}
                  aria-expanded={tagsExpanded}
                  aria-label={`Toggle tags for ${targetEl.title} in preview`}
                  title={tagsExpanded ? 'Hide tags' : 'Show tags & relationships'}
                  onClick={() => setTagsExpanded((v) => !v)}
                >
                  <Tag size={11} />
                  <span>{targetGraph!.derivedTags.length || targetGraph!.incoming.length}</span>
                </button>
              )}
              {targetEl.archived && onRestoreArchived ? (
                <button
                  type="button"
                  className="jump-btn"
                  title={`Restore ${targetEl.title} back to canvas`}
                  onClick={() => onRestoreArchived(targetEl.id)}
                >
                  <ArchiveRestore size={13} />
                  Restore
                </button>
              ) : (
                <button
                  type="button"
                  className="jump-btn"
                  title={`Jump viewport to ${targetEl.title}`}
                  onClick={() => onJump(targetEl.id)}
                >
                  <ArrowUpRight size={13} />
                  Jump
                </button>
              )}
              <button
                type="button"
                className={`iconbtn${editingCopy ? ' active' : ''}`}
                title={editingCopy ? 'Done editing' : 'Edit element directly'}
                aria-label={editingCopy ? 'Done editing preview' : `Edit ${targetEl.title} in preview`}
                onClick={() => setEditingCopy((v) => !v)}
              >
                {editingCopy ? <Check size={14} /> : <Pencil size={13} />}
              </button>
              <button type="button" className="iconbtn" aria-label="Close preview" onClick={onClose}>
                <X size={15} />
              </button>
            </div>
          </div>

          {tagsExpanded && (targetGraph?.derivedTags.length ?? 0) + (targetGraph?.incoming.length ?? 0) > 0 && (
            <div className="peek-tags">
              {targetGraph!.derivedTags.map((tag) => (
                <span key={tag} className="derived-tag">
                  <Tag size={10} />
                  {tag}
                </span>
              ))}
              {targetGraph!.incoming.map((inc, i) => (
                <span key={i} className="rel-chip static">
                  {inc.relationship ? <em>{inc.relationship}</em> : <em>from</em>}
                  <span>{inc.fromTitle}</span>
                </span>
              ))}
            </div>
          )}

          <div
            className="peek-scroll"
            onDoubleClick={(e) => {
              if (editingCopy || (e.target as HTMLElement).closest('a, button, iframe, video')) return
              setEditingCopy(true)
            }}
          >
            {editingCopy ? (
              <RichEditor
                boardId={boardId}
                elementId={targetEl.id}
                elementTitle={targetEl.title}
                body={targetEl.body}
                elementsById={elementsById}
                compact
                onChange={(nextHtml) => onUpdateElement(targetEl.id, { body: nextHtml })}
                onDone={() => setEditingCopy(false)}
                onActivateLink={onNestedActivate}
              />
            ) : (
              <RichBody
                boardId={boardId}
                elementId={targetEl.id}
                body={targetEl.body}
                elementsById={elementsById}
                questions={questions}
                onActivateLink={onNestedActivate}
                onOpenExternal={onOpenExternal}
              />
            )}
          </div>

          {win.anchorIndex !== undefined && (
            <div className="peek-link-bar">
              <button type="button" className="linkish" onClick={() => onEditLink(windowRect())}>
                <Link2 size={12} /> Edit link
              </button>
              <button type="button" className="linkish" onClick={() => onAttachQuestion(windowRect())}>
                <MessageCircleQuestion size={12} /> Ask AI
              </button>
              <button type="button" className="linkish danger-text" onClick={onUnlink}>
                <Unlink size={12} /> Unlink
              </button>
            </div>
          )}
        </div>
      )}

      {!targetEl && win.targetId && (
        <div className="peek-missing">
          <div
            className="popover-head peek-drag-bar"
            title="Drag header to move window"
            onPointerDown={startWindowDrag}
          >
            <span className="popover-title">
              <GripVertical size={13} className="ccard-grip" />
              Linked element removed ({win.targetId})
            </span>
            <button type="button" className="iconbtn" aria-label="Close" onClick={onClose}>
              <X size={15} />
            </button>
          </div>
          {win.anchorIndex !== undefined && (
            <div className="peek-link-bar">
              <button type="button" className="linkish" onClick={() => onEditLink(windowRect())}>
                <Link2 size={12} /> Relink
              </button>
              <button type="button" className="linkish danger-text" onClick={onUnlink}>
                <Unlink size={12} /> Remove broken link
              </button>
            </div>
          )}
        </div>
      )}

      {qaThreads.length > 0 && (
        <div className="peek-qa-pane">
          <div
            className={`popover-head qa-head${!targetEl ? ' peek-drag-bar' : ''}`}
            title={!targetEl ? 'Drag header to move window' : undefined}
            onPointerDown={!targetEl ? startWindowDrag : undefined}
          >
            <span className="popover-title">
              {!targetEl && <GripVertical size={13} className="ccard-grip" />}
              <MessageCircleQuestion size={14} className="accent-violet" />
              <span>AI Q&amp;A · “{win.label.length > 36 ? win.label.slice(0, 36) + '…' : win.label}”</span>
            </span>
            {!targetEl && (
              <button type="button" className="iconbtn" aria-label="Close Q&A" onClick={onClose}>
                <X size={15} />
              </button>
            )}
          </div>

          <div className="peek-qa-scroll">
            {qaThreads.map((thread) => (
              <div key={thread.id} className="qa-thread">
                {thread.messages.map((msg, idx) => (
                  <div key={idx} className={`qa-msg qa-${msg.role}`}>
                    <div className="qa-msg-role">{msg.role === 'user' ? 'Question' : 'Answer'}</div>
                    {msg.role === 'assistant' ? (
                      <RichBody
                        boardId={boardId}
                        elementId={thread.elementId}
                        body={msg.text}
                        elementsById={elementsById}
                        questions={questions}
                        onActivateLink={onNestedActivate}
                        onOpenExternal={onOpenExternal}
                      />
                    ) : (
                      <p>{msg.text}</p>
                    )}
                    {msg.role === 'assistant' && (
                      <div className="qa-msg-actions">
                        <button
                          type="button"
                          className="linkish"
                          onClick={() => {
                            void navigator.clipboard?.writeText(msg.text)
                            setCopiedId(`${thread.id}-${idx}`)
                            setTimeout(() => setCopiedId(''), 1500)
                          }}
                        >
                          <Copy size={11} /> {copiedId === `${thread.id}-${idx}` ? 'Copied' : 'Copy'}
                        </button>
                        <button
                          type="button"
                          className="linkish"
                          onClick={() => onInsertAnswer(thread.elementId, msg.text)}
                        >
                          <Plus size={11} /> Append to note
                        </button>
                      </div>
                    )}
                  </div>
                ))}
                {thread.status === 'pending' && (
                  <div className="qa-pending" role="status">
                    <Loader2 size={13} className="spin" />
                    Thinking with codebase &amp; canvas context…
                  </div>
                )}
                {thread.status === 'error' && (
                  <p className="qa-error" role="alert">
                    {thread.error || 'Could not get an answer.'}
                  </p>
                )}
                <div className="qa-thread-foot">
                  <button
                    type="button"
                    className="linkish danger-text"
                    onClick={() => onRemoveQuestion(thread.id)}
                  >
                    <Trash2 size={11} /> Remove Q&amp;A highlight
                  </button>
                </div>
              </div>
            ))}
          </div>

          {activeQa && (
            <form
              className="qa-followup"
              onSubmit={(e) => {
                e.preventDefault()
                const text = followUp.trim()
                if (!text) return
                if (!hasConnection) {
                  onManageConnections()
                  return
                }
                setFollowUp('')
                onAskFollowUp(activeQa.id, text)
              }}
            >
              <input
                value={followUp}
                disabled={activeQa.status === 'pending'}
                placeholder="Ask a follow-up question…"
                onChange={(e) => setFollowUp(e.target.value)}
              />
              <button type="submit" className="send" disabled={!followUp.trim() || activeQa.status === 'pending'} aria-label="Send follow-up">
                <Send size={13} />
              </button>
            </form>
          )}
        </div>
      )}

      <div
        className="peek-resize"
        role="separator"
        aria-label="Resize preview window"
        title="Drag to resize window"
        onPointerDown={startWindowResize}
      />
    </div>
  )
}

// ─── 4. Inline AI Agent Prompt Box ──────────────────────────────────────────

export function AiPromptPopover({
  anchor,
  elementTitle,
  derivedTags,
  selectedText,
  codebaseName,
  initialMode,
  hasConnection,
  onSubmit,
  onManageConnections,
  onClose,
}: {
  anchor: { x: number; y: number; width?: number; height?: number }
  elementTitle: string
  derivedTags: string[]
  selectedText?: string
  codebaseName?: string
  initialMode: 'question' | 'edit'
  hasConnection: boolean
  onSubmit: (mode: 'question' | 'edit', prompt: string) => void
  onManageConnections: () => void
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const pos = useAnchoredStyle(anchor, 'beside', ref)
  const [mode, setMode] = useState<'question' | 'edit'>(initialMode)
  const [text, setText] = useState('')

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  const send = () => {
    const clean = text.trim()
    if (!clean) return
    if (!hasConnection) {
      onManageConnections()
      return
    }
    onSubmit(mode, clean)
  }

  return (
    <div
      ref={ref}
      className={`popover ai-prompt-popover mode-${mode}`}
      role="dialog"
      aria-label={mode === 'question' ? `Ask AI about ${elementTitle}` : `Edit ${elementTitle} with AI`}
      style={{ left: pos.left, top: pos.top }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="popover-head">
        <span className="popover-title">
          <Sparkles size={14} className={mode === 'question' ? 'accent-violet' : 'accent-orange'} />
          <span>{elementTitle}</span>
          {derivedTags.length > 0 && <span className="mini-tag">{derivedTags[0]}</span>}
        </span>
        <button type="button" className="iconbtn" aria-label="Close AI prompt" onClick={onClose}>
          <X size={15} />
        </button>
      </div>

      <div className="ai-mode-row">
        <div className="seg" role="group" aria-label="AI action">
          <button
            type="button"
            aria-pressed={mode === 'question'}
            onClick={() => setMode('question')}
          >
            <MessageCircleQuestion size={12} /> Ask question
          </button>
          <button
            type="button"
            aria-pressed={mode === 'edit'}
            onClick={() => setMode('edit')}
          >
            <Wand2 size={12} /> Edit element
          </button>
        </div>
        {codebaseName && (
          <span className="codebase-pill" title={`AI can inspect ${codebaseName} (read-only)`}>
            repo: {codebaseName}
          </span>
        )}
      </div>

      {selectedText && (
        <div className="ai-quote">
          “{selectedText.length > 96 ? selectedText.slice(0, 96) + '…' : selectedText}”
        </div>
      )}

      {!hasConnection && (
        <div className="ai-no-conn">
          <span>Connect Codex or Claude Code to run AI prompts.</span>
          <button type="button" className="linkish" onClick={onManageConnections}>
            Add connection
          </button>
        </div>
      )}

      <div className="composer ai-composer">
        <textarea
          autoFocus
          rows={2}
          aria-label={mode === 'question' ? 'Ask a question' : 'Describe your edit'}
          placeholder={
            mode === 'question'
              ? selectedText
                ? 'Ask about this highlighted text… (pins a purple Q&A highlight)'
                : 'Ask a question about this element or the codebase…'
              : selectedText
                ? 'Tell the AI how to update this section, table, or chart…'
                : 'Tell the AI how to edit this element…'
          }
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              send()
            }
          }}
        />
        <button
          type="button"
          className="send"
          disabled={!text.trim()}
          aria-label={mode === 'question' ? 'Ask AI' : 'Apply AI edit'}
          onClick={send}
        >
          <Send size={14} />
        </button>
      </div>
    </div>
  )
}
