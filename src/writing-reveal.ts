// "Writing" reveal for AI-written card content: text types itself in, and media/blocks appear as the
// cursor reaches them. Purely visual — the DOM is restored to its full content when the reveal ends.
import { useLayoutEffect } from 'react'
import type { RefObject } from 'react'

const BLOCK_SELECTOR = 'img, video, iframe, svg, canvas, [data-type], .live-widget-box, .canvas-viz, .viz-box'

export function useWritingReveal(ref: RefObject<HTMLElement | null>, token?: number) {
  useLayoutEffect(() => {
    const root = ref.current
    if (!root || !token) return
    if (Date.now() - token > 4000) return
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return

    // Ordered list of steps: text nodes reveal character by character, blocks pop in when reached.
    type Step = { kind: 'text'; node: Text; full: string } | { kind: 'block'; el: HTMLElement; style: string | null }
    const steps: Step[] = []
    const blocks = new Set<HTMLElement>()
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeType === Node.ELEMENT_NODE) {
        const el = n as HTMLElement
        if (el.matches(BLOCK_SELECTOR) && !el.closest('a, button') && ![...blocks].some((b) => b.contains(el))) {
          blocks.add(el)
          steps.push({ kind: 'block', el, style: el.getAttribute('style') })
        }
        continue
      }
      const text = n as Text
      if (!text.data.trim() || [...blocks].some((b) => b.contains(text))) continue
      steps.push({ kind: 'text', node: text, full: text.data })
    }
    const total = steps.reduce((sum, s) => sum + (s.kind === 'text' ? s.full.length : 40), 0)
    if (!total) return

    for (const s of steps) {
      if (s.kind === 'text') s.node.data = ''
      else {
        s.el.style.opacity = '0'
        s.el.style.transform = 'translateY(6px)'
        s.el.style.transition = 'opacity .28s ease, transform .28s ease'
      }
    }
    root.classList.add('ai-writing')

    // Fast enough to stay snappy on long cards, slow enough to read as "being written".
    const duration = Math.min(2600, Math.max(700, total * 4))
    const delay = Math.max(0, token - Date.now())
    const start = performance.now() + delay
    let shown = 0
    let stepIdx = 0
    let consumed = 0
    let raf = 0
    const finish = () => {
      for (const s of steps) {
        if (s.kind === 'text') s.node.data = s.full
        else if (s.style === null) s.el.removeAttribute('style')
        else s.el.setAttribute('style', s.style)
      }
      root.classList.remove('ai-writing')
    }
    const tick = (now: number) => {
      if (now < start) {
        raf = requestAnimationFrame(tick)
        return
      }
      const target = Math.min(total, Math.round(((now - start) / duration) * total))
      while (shown < target && stepIdx < steps.length) {
        const s = steps[stepIdx]
        const size = s.kind === 'text' ? s.full.length : 40
        const take = Math.min(size - (shown - consumed), target - shown)
        shown += take
        if (s.kind === 'text') s.node.data = s.full.slice(0, shown - consumed)
        else {
          s.el.style.opacity = '1'
          s.el.style.transform = 'none'
        }
        if (shown - consumed >= size) {
          consumed += size
          stepIdx++
        }
      }
      if (shown >= total) {
        finish()
        return
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      finish()
    }
  }, [ref, token])
}
