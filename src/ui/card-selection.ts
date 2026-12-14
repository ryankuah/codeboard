import { createContext, useContext, useEffect } from 'react'
import type { MouseEvent, RefObject } from 'react'

export type ForkSelection = (quote: string, messageId?: string) => void

const SelectionContext = createContext<ForkSelection | null>(null)
export const ForkSelectionProvider = SelectionContext.Provider
export const useForkSelection = () => useContext(SelectionContext)

/** Viewers such as xterm and SuperDoc paint selections outside the DOM text range. */
export function useSelectionMenu(read: (target: Element) => string | undefined) {
  const fork = useForkSelection()
  return (event: MouseEvent<HTMLElement>) => {
    if (!fork || !(event.target instanceof Element)) return
    const text = read(event.target)
    if (!text?.trim()) return
    event.preventDefault()
    event.stopPropagation()
    fork(text)
  }
}

/** Only consume a right-click on a selection in this card. Other clicks keep the viewer's own menu. */
export function forkHighlightedText(event: MouseEvent<HTMLElement>, fork: ForkSelection) {
  const root = event.currentTarget
  const target = event.target
  if (!(target instanceof Element) || !root.contains(target) || target.closest('.xterm, .cm-content')) return
  let text: string
  let end: Element | null = target
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    if (target.type === 'password' || target.selectionStart == null || target.selectionEnd == null) return
    text = target.value.slice(target.selectionStart, target.selectionEnd)
  } else {
    const selection = window.getSelection()
    if (!selection?.rangeCount || selection.isCollapsed) return
    const range = selection.getRangeAt(0)
    if (!root.contains(range.commonAncestorContainer)) return
    if ((event.clientX || event.clientY) && !Array.from(range.getClientRects()).some((rect) =>
      event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom
    )) return
    text = selection.toString()
    // A selection can span messages, in either drag direction. Anchor to the last one in document order.
    end = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement
  }
  if (!text.trim()) return
  event.preventDefault()
  event.stopPropagation()
  fork(text, end?.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId)
}

/** Chromium reports the selection for the clicked guest frame, including cross-origin frames. */
export function useWebviewSelection(ref: RefObject<HTMLElement | null>) {
  const fork = useForkSelection()
  useEffect(() => {
    const view = ref.current
    if (!view || !fork) return
    const menu = (event: Event) => {
      const text = (event as Event & { params?: { selectionText?: string } }).params?.selectionText
      if (text?.trim()) {
        event.preventDefault()
        fork(text)
      }
    }
    view.addEventListener('context-menu', menu)
    return () => view.removeEventListener('context-menu', menu)
  }, [ref, fork])
}
