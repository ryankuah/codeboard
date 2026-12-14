import { createContext, useContext, useLayoutEffect, useState, type RefObject } from 'react'
import type { WidgetChild } from '../core/board'

export type WidgetSlot = {
  id: string
  key: string
  x: number
  y: number
  w: number
  h: number
  visible: boolean
  clip: number[]
}

export const WidgetLayout = createContext<(frame: HTMLIFrameElement, host: string, slots: WidgetSlot[], children: WidgetChild[]) => void>(() => {})

/** Frame coordinates are CSS pixels before the board's pan/zoom transform. Bound all clipping to the actual frame. */
function readWidgetLayout(frame: HTMLIFrameElement, raw: unknown[], prefix: string) {
  const host = frame.closest<HTMLElement>('[data-stage-card]')
  if (!host) return
  const outer = host.getBoundingClientRect()
  const scale = outer.width / host.offsetWidth
  if (!scale) return
  const inner = frame.getBoundingClientRect()
  const viewport = frame.closest('.chat-scroll')?.getBoundingClientRect()
  const slots: WidgetSlot[] = []
  const children: WidgetChild[] = []
  const str = (v: unknown, n = 120) => typeof v === 'string' ? v.trim().slice(0, n) : ''
  for (const value of raw.slice(0, 32)) {
    if (!value || typeof value !== 'object') continue
    const item = value as Record<string, unknown> & Record<'x' | 'y' | 'w' | 'h' | 'left' | 'right' | 'top' | 'bottom', number>
    const { x, y, w, h, top, left, right, bottom, kind } = item
    if (![x, y, w, h, top, left, right, bottom].every(Number.isFinite) || w <= 0 || h <= 0 || w > 8192 || h > 8192) continue
    const id = str(item.id)
    const key = str(item.key) && prefix + str(item.key)
    if (!id) {
      if (!key || (kind !== 'thread' && kind !== 'doc')) continue
      children.push({ key, kind, title: str(item.title), body: str(item.body, 65536) })
    }
    const t = Math.max(0, Math.max(0, top, viewport ? (viewport.top - inner.top) / scale : 0) - y)
    const l = Math.max(0, Math.max(0, left) - x)
    const r = Math.max(0, x + w - Math.min(frame.clientWidth, right))
    const b = Math.max(0, y + h - Math.min(frame.clientHeight, bottom, viewport ? (viewport.bottom - inner.top) / scale : Infinity))
    slots.push({
      id, key, x: x + (inner.left - outer.left) / scale, y: y + (inner.top - outer.top) / scale, w, h,
      visible: t + b < h && l + r < w, clip: [t, r, b, l],
    })
  }
  return { slots, children }
}

/** Observe only messages from this frame. Inline reply widgets also move as their conversation scrolls. */
export function useWidgetLayout(ref: RefObject<HTMLIFrameElement | null>, reload: number) {
  const layout = useContext(WidgetLayout)
  const [embedded, setEmbedded] = useState(false)
  useLayoutEffect(() => {
    const frame = ref.current
    const host = frame?.closest<HTMLElement>('[data-stage-card]')?.dataset.stageCard
    if (!frame || !host) return
    const message = frame.closest<HTMLElement>('[data-msg-id]')
    const prefix = message ? message.dataset.msgId + ':' + Array.from(message.querySelectorAll('.live-widget-frame')).indexOf(frame) + ':' : ''
    const scroll = frame.closest('.chat-scroll')
    let raw: unknown[] = []
    const update = () => {
      const result = readWidgetLayout(frame, raw, prefix)
      if (!result) return
      layout(frame, host, result.slots, result.children)
      setEmbedded(Boolean(result.slots.length))
    }
    const sizes = new ResizeObserver(() => { if (raw.length) update() })
    sizes.observe(frame)
    if (scroll) sizes.observe(scroll)
    if (message) sizes.observe(message)
    function onMessage(event: MessageEvent) {
      if (event.source !== ref.current?.contentWindow || !event.data?.codeboard || !Array.isArray(event.data.cardSlots)) return
      if (!raw.length && !event.data.cardSlots.length) return
      raw = event.data.cardSlots
      update()
    }
    const onScroll = () => { if (raw.length) update() }
    scroll?.addEventListener('scroll', onScroll)
    window.addEventListener('message', onMessage)
    return () => {
      sizes.disconnect()
      scroll?.removeEventListener('scroll', onScroll)
      window.removeEventListener('message', onMessage)
      layout(frame, host, [], [])
    }
  }, [layout, ref, reload])
  return embedded
}
