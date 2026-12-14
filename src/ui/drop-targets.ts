// Cards that take drops. Each card body registers what it accepts while it's mounted (a doc inserts text and pictures,
// a terminal takes commands, a thread puts things in its message box, a sheet fills cells…), and every drag — reply
// blocks, selected reply text, board cards and tabs, files from Finder — asks the topmost card under the pointer.
// Only things that make sense go in: content goes into editors, tools never go inside documents.
import { useEffect, useRef } from 'react'
import type { DroppedContent } from '../core/drag'
import type { Card, MessageRef } from '../core/model'

export type DropPayload =
  /** Picked blocks or selected text from a reply. */
  | { kind: 'content'; content: DroppedContent; fromThreadId?: string }
  /** A board card, or a tab from a side panel. */
  | { kind: 'card'; card: Card }
  /** Files from Finder: only their types are known while dragging; the files themselves arrive with the drop. */
  | { kind: 'files'; mimeTypes: string[]; files?: File[]; paths?: string[] }

export type DropTarget = {
  /** What a drop does here, as a hint ("Insert into Spec"), or null when this card doesn't take it. */
  accepts(p: DropPayload): string | null
  drop(p: DropPayload, point: { x: number; y: number }): void | Promise<void>
}

const targets = new Map<string, { current: DropTarget | null }>()

/** Register `target` for the card while the component is mounted (the latest closures are always used). */
export function useDropTarget(cardId: string, target: DropTarget | null): void {
  const ref = useRef(target)
  ref.current = target
  useEffect(() => {
    targets.set(cardId, ref)
    return () => {
      if (targets.get(cardId) === ref) targets.delete(cardId)
    }
  }, [cardId])
}

export type DropHit = { cardId: string; label: string; target: DropTarget; el: HTMLElement }

/**
 * The card under the point that takes this payload (only the topmost card is asked). `exclude`: cards that never take it
 * (a reply's own thread), which also hide what's under them; `passThrough`: cards looked through (the ones being dragged).
 */
export function dropTargetAt(
  x: number,
  y: number,
  p: DropPayload,
  opts: { exclude?: Set<string>; passThrough?: Set<string> } = {},
): DropHit | null {
  for (const el of document.elementsFromPoint(x, y)) {
    const cardEl = (el as HTMLElement).closest?.<HTMLElement>('.rf-card[data-frame-id]')
    if (!cardEl) continue
    const cardId = cardEl.dataset.frameId!
    if (opts.passThrough?.has(cardId)) continue
    if (opts.exclude?.has(cardId)) return null
    const target = targets.get(cardId)?.current
    const label = target?.accepts(p)
    return target && label ? { cardId, label, target, el: cardEl } : null
  }
  return null
}

// ─── Hover hint: the target card gets an outline and a pill saying what the drop will do ───

let hinted: HTMLElement | null = null

export function showDropHint(hit: { el: HTMLElement; label: string } | null): void {
  if (hinted && hinted !== hit?.el) {
    hinted.classList.remove('drop-insert-target')
    delete hinted.dataset.dropHint
  }
  hinted = hit?.el ?? null
  if (hit) {
    hit.el.classList.add('drop-insert-target')
    hit.el.dataset.dropHint = hit.label
  }
}

// ─── Native (HTML5) drags: dragover can't read the data, so the source says what it carries here ───

let nativeDrag: DropPayload | null = null

export function setNativeDrag(p: DropPayload | null): void {
  nativeDrag = p
}

export function currentNativeDrag(): DropPayload | null {
  return nativeDrag
}

// ─── A thread's message box, filled from outside (a drop) ───

export type ComposerDrop = { text?: string; refs?: MessageRef[]; point?: { x: number; y: number } }
const composerListeners = new Map<string, Set<(d: ComposerDrop) => void>>()

/** Put text (and refs) into a thread's message box. */
export function dropIntoComposer(threadId: string, d: ComposerDrop): void {
  for (const fn of composerListeners.get(threadId) ?? []) fn(d)
}

export function onComposerDrop(threadId: string, fn: (d: ComposerDrop) => void): () => void {
  let set = composerListeners.get(threadId)
  if (!set) composerListeners.set(threadId, (set = new Set()))
  set.add(fn)
  return () => {
    set!.delete(fn)
    if (!set!.size) composerListeners.delete(threadId)
  }
}

// ─── Selecting the card a drop went into (so you see it land), set by the card stage ───

let selectCard: ((id: string) => void) | null = null

export function setDropSelect(fn: ((id: string) => void) | null): void {
  selectCard = fn
}

export function selectDropTarget(id: string): void {
  selectCard?.(id)
}

// ─── Routing native drags (selected reply text, Finder files) to the card under the pointer ───

/**
 * Listen for HTML5 drags over cards for the whole window, in the capture phase: a card that takes the drag gets it
 * before the editor inside does its own thing (ProseMirror would insert the text a second time) and before the board
 * opens dropped files as new cards. Drags no card takes pass through untouched.
 */
export function installNativeDropRouting(pathForFile: (f: File) => string): () => void {
  const payloadOf = (dt: DataTransfer | null): DropPayload | null => {
    if (nativeDrag) return nativeDrag
    if (!dt || !Array.from(dt.types).includes('Files')) return null
    const mimeTypes = Array.from(dt.items ?? [])
      .filter((i) => i.kind === 'file')
      .map((i) => i.type || 'application/octet-stream')
    return { kind: 'files', mimeTypes }
  }
  const clearBoardDrop = () => {
    const el = document.querySelector('.canvas.drop-active')
    if (el) el.dispatchEvent(new DragEvent('dragleave', { bubbles: true }))
  }
  const onOver = (e: DragEvent) => {
    const p = payloadOf(e.dataTransfer)
    const hit = p ? dropTargetAt(e.clientX, e.clientY, p) : null
    if (hit) clearBoardDrop()
    showDropHint(hit)
    if (!hit) return
    e.preventDefault()
    e.stopPropagation()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  }
  const onDrop = (e: DragEvent) => {
    let p = payloadOf(e.dataTransfer)
    showDropHint(null)
    if (p?.kind === 'files') {
      const files = Array.from(e.dataTransfer?.files ?? [])
      const mimeTypes = files.length ? files.map((f) => f.type || 'application/octet-stream') : p.mimeTypes
      p = { ...p, mimeTypes, files, paths: files.map(pathForFile).filter(Boolean) }
    }
    const hit = p ? dropTargetAt(e.clientX, e.clientY, p) : null
    setNativeDrag(null)
    if (!hit || !p) return
    clearBoardDrop()
    e.preventDefault()
    e.stopPropagation()
    void hit.target.drop(p, { x: e.clientX, y: e.clientY })
  }
  const onLeave = (e: DragEvent) => {
    if (e.isTrusted && !e.relatedTarget) showDropHint(null)
  }
  const onEnd = () => {
    setNativeDrag(null)
    showDropHint(null)
    clearBoardDrop()
  }
  window.addEventListener('dragover', onOver, true)
  window.addEventListener('drop', onDrop, true)
  window.addEventListener('dragleave', onLeave, true)
  window.addEventListener('dragend', onEnd, true)
  return () => {
    window.removeEventListener('dragover', onOver, true)
    window.removeEventListener('drop', onDrop, true)
    window.removeEventListener('dragleave', onLeave, true)
    window.removeEventListener('dragend', onEnd, true)
    setNativeDrag(null)
    showDropHint(null)
  }
}
