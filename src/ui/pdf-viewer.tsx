// PDFs drawn with pdf.js (Apache-2.0): the pages fill the card at its width, with a thin strip of page thumbnails
// on the left that can be hidden. Pages are drawn only when they're near the view, and their text can be selected.
// Loaded only when a PDF card is shown.
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { GlobalWorkerOptions, TextLayer, getDocument } from 'pdfjs-dist'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { Minus, PanelLeft, Plus } from 'lucide-react'
import { cardFiles } from './bridge'

GlobalWorkerOptions.workerSrc = workerUrl

type PageSize = { w: number; h: number }

const ZOOMS = [0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 3]
const MAX_CANVAS_PIXELS = 8_000_000
const RAIL_MIN_WIDTH = 420
const PAGE_GAP = 12

/** Index of the last page whose top is at or above `y` (pages are in order, top to bottom). */
function lastPageAbove(pages: HTMLCollectionOf<HTMLElement>, y: number): number {
  let lo = 0
  let hi = pages.length - 1
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1
    if (pages[m].offsetTop <= y) lo = m
    else hi = m - 1
  }
  return lo
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** The document and its page sizes (PDF units), reloaded when the file changes. */
function usePdf(absPath: string, version: number) {
  const [state, setState] = useState<{ doc?: PDFDocumentProxy; sizes?: PageSize[]; error?: string }>({})
  useEffect(() => {
    let alive = true
    let task: ReturnType<typeof getDocument> | undefined
    ;(async () => {
      const r = await cardFiles.read(absPath, true)
      if (!r.exists || !r.base64) throw new Error('The file is missing.')
      task = getDocument({ data: base64ToBytes(r.base64), verbosity: 0 })
      const doc = await task.promise
      const sizes = await Promise.all(
        Array.from({ length: doc.numPages }, (_, i) =>
          doc.getPage(i + 1).then((p) => {
            const v = p.getViewport({ scale: 1 })
            return { w: v.width, h: v.height }
          }),
        ),
      )
      if (alive) setState({ doc, sizes })
    })().catch((e) => alive && setState({ error: errorText(e) }))
    return () => {
      alive = false
      void task?.destroy()
    }
  }, [absPath, version])
  return state
}

/** Width of an element, settled (not every pixel of a resize re-draws the pages). */
function useSettledWidth(ref: React.RefObject<HTMLElement | null>, delay = 140) {
  const [live, setLive] = useState(0)
  const [settled, setSettled] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    let timer = 0
    const measure = () => {
      const w = el.clientWidth
      setLive(w)
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setSettled(w), delay)
    }
    measure()
    setSettled(el.clientWidth)
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => {
      ro.disconnect()
      window.clearTimeout(timer)
    }
  }, [ref, delay])
  return { live, settled }
}

/** Is the element within `margin` of its scrolling parent's view? */
function useNearView(ref: React.RefObject<HTMLElement | null>, root: React.RefObject<HTMLElement | null>, margin = '600px 0px') {
  const [near, setNear] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const io = new IntersectionObserver((entries) => setNear(entries.some((e) => e.isIntersecting)), { root: root.current, rootMargin: margin })
    io.observe(el)
    return () => io.disconnect()
  }, [ref, root, margin])
  return near
}

/** Draw page `n` into `host` at `cssWidth` (sharp for the screen), optionally with a selectable text layer. */
function usePageDrawing(
  host: React.RefObject<HTMLDivElement | null>,
  doc: PDFDocumentProxy,
  n: number,
  size: PageSize,
  cssWidth: number,
  enabled: boolean,
  withText: boolean,
) {
  useEffect(() => {
    const el = host.current
    if (!el || !enabled || cssWidth <= 0) return
    let cancelled = false
    let render: { cancel(): void } | undefined
    let text: TextLayer | undefined
    ;(async () => {
      const page = await doc.getPage(n)
      if (cancelled) return
      const scale = cssWidth / size.w
      const viewport = page.getViewport({ scale })
      // Sharper than the screen's pixel ratio, so the page stays crisp when the board is zoomed in a little, but
      // within a pixel budget (a canvas this size is ~4 bytes a pixel).
      const want = (window.devicePixelRatio || 1) * (withText ? 1.5 : 1)
      const ratio = Math.max(1, Math.min(want, Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height))))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.floor(viewport.width * ratio))
      canvas.height = Math.max(1, Math.floor(viewport.height * ratio))
      const task = page.render({ canvas, viewport, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] })
      render = task
      await task.promise
      if (cancelled) return
      const old = el.querySelector('canvas')
      if (old) old.replaceWith(canvas)
      else el.prepend(canvas)
      if (!withText) return
      const layer = document.createElement('div')
      layer.className = 'textLayer'
      el.style.setProperty('--total-scale-factor', String(scale))
      el.style.setProperty('--scale-round-x', '1px')
      el.style.setProperty('--scale-round-y', '1px')
      text = new TextLayer({ textContentSource: page.streamTextContent(), container: layer, viewport })
      await text.render()
      if (cancelled) return
      el.querySelector('.textLayer')?.remove()
      el.appendChild(layer)
    })().catch(() => {
      // A cancelled render rejects; a page that fails to draw stays blank.
    })
    return () => {
      cancelled = true
      render?.cancel()
      text?.cancel()
    }
  }, [host, doc, n, size, cssWidth, enabled, withText])

  // Pages far from the view give their canvas back; they're drawn again when they come near.
  useEffect(() => {
    if (enabled) return
    const el = host.current
    el?.querySelector('canvas')?.remove()
    el?.querySelector('.textLayer')?.remove()
  }, [host, enabled])
}

function PdfPage({
  doc,
  n,
  size,
  width,
  drawWidth,
  scroller,
}: {
  doc: PDFDocumentProxy
  n: number
  size: PageSize
  /** Shown width (follows the card as it resizes). */
  width: number
  /** Width the page is drawn at (settles after a resize). */
  drawWidth: number
  scroller: React.RefObject<HTMLDivElement | null>
}) {
  const ref = useRef<HTMLDivElement>(null)
  const near = useNearView(ref, scroller)
  usePageDrawing(ref, doc, n, size, drawWidth, near, true)
  return <div ref={ref} className="pdf-page" data-page={n} aria-label={`Page ${n}`} style={{ width, height: (width * size.h) / size.w }} />
}

const THUMB_W = 64

function PdfThumb({
  doc,
  n,
  size,
  current,
  rail,
  onPick,
}: {
  doc: PDFDocumentProxy
  n: number
  size: PageSize
  current: boolean
  rail: React.RefObject<HTMLDivElement | null>
  onPick(n: number): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const near = useNearView(ref, rail, '300px 0px')
  usePageDrawing(ref, doc, n, size, THUMB_W, near, false)
  return (
    <button type="button" className={`pdf-thumb${current ? ' on' : ''}`} aria-label={`Go to page ${n}`} aria-current={current ? 'page' : undefined} onClick={() => onPick(n)}>
      <div ref={ref} className="pdf-thumb-page" style={{ height: (THUMB_W * size.h) / size.w }} />
      <span>{n}</span>
    </button>
  )
}

export default function PdfViewer({ absPath, version, interactive }: { absPath: string; version: number; interactive: boolean }) {
  const { doc, sizes, error } = usePdf(absPath, version)
  const rootRef = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const rail = useRef<HTMLDivElement>(null)
  const root = useSettledWidth(rootRef)
  const view = useSettledWidth(scroller)
  const [railChoice, setRailChoice] = useState<boolean | null>(null)
  const railOpen = railChoice ?? root.live >= RAIL_MIN_WIDTH
  const [zoom, setZoom] = useState(1)
  const [current, setCurrent] = useState(1)
  const [pageDraft, setPageDraft] = useState<string | null>(null)

  // Pages are as wide as the view (less its padding) at 100%; zoom scales from there.
  const fit = (w: number) => Math.max(80, (w - 2 * PAGE_GAP) * zoom)
  const pageWidth = fit(view.live)
  const drawWidth = Math.round(fit(view.settled || view.live))

  // Where the view is, as a page and how far into it, so zooming or resizing keeps the same spot in view.
  const anchor = useRef({ index: 0, frac: 0 })
  const onScroll = useCallback(() => {
    const sc = scroller.current
    if (!sc) return
    const pages = sc.children as HTMLCollectionOf<HTMLElement>
    if (!pages.length) return
    const top = lastPageAbove(pages, sc.scrollTop + PAGE_GAP)
    const el = pages[top]
    anchor.current = { index: top, frac: (sc.scrollTop - (el.offsetTop - PAGE_GAP)) / (el.offsetHeight + PAGE_GAP) }
    // The current page is the last one whose top is above a third of the way down the view.
    const page = lastPageAbove(pages, sc.scrollTop + sc.clientHeight / 3) + 1
    setCurrent((c) => (c === page ? c : page))
  }, [])

  useLayoutEffect(() => {
    const sc = scroller.current
    const el = sc?.children[anchor.current.index] as HTMLElement | undefined
    if (!sc || !el) return
    sc.scrollTop = el.offsetTop - PAGE_GAP + anchor.current.frac * (el.offsetHeight + PAGE_GAP)
  }, [pageWidth])

  // Zooming keeps the middle of the page in the middle of the view.
  useLayoutEffect(() => {
    const sc = scroller.current
    if (sc) sc.scrollLeft = (sc.scrollWidth - sc.clientWidth) / 2
  }, [zoom])

  // Keep the current page's thumbnail in view (scrolling only the strip: scrollIntoView would also move the board).
  useEffect(() => {
    const r = rail.current
    const t = r?.children[current - 1] as HTMLElement | undefined
    if (!r || !t) return
    if (t.offsetTop < r.scrollTop) r.scrollTop = t.offsetTop - 8
    else if (t.offsetTop + t.offsetHeight > r.scrollTop + r.clientHeight) r.scrollTop = t.offsetTop + t.offsetHeight - r.clientHeight + 8
  }, [current, railOpen])

  const goTo = (n: number) => {
    const sc = scroller.current
    const el = sc?.children[n - 1] as HTMLElement | undefined
    if (!sc || !el) return
    sc.scrollTo({ top: el.offsetTop - PAGE_GAP })
    setCurrent(n)
  }

  const stepZoom = (dir: 1 | -1) => {
    const i = ZOOMS.findIndex((z) => z >= zoom - 1e-6)
    const next = ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, (i < 0 ? ZOOMS.length - 1 : i) + dir))]
    setZoom(next)
  }

  const count = sizes?.length ?? 0
  const shownPercent = sizes?.length ? Math.round((pageWidth / sizes[0].w) * 100) : 100

  return (
    <div ref={rootRef} className={`pdf-viewer${interactive ? '' : ' passive'}`}>
      <div className="pdf-bar" role="toolbar" aria-label="PDF">
        <button type="button" className={`iconbtn${railOpen ? ' on' : ''}`} aria-label={railOpen ? 'Hide pages' : 'Show pages'} aria-pressed={railOpen} title={railOpen ? 'Hide pages' : 'Show pages'} onClick={() => setRailChoice(!railOpen)}>
          <PanelLeft size={14} />
        </button>
        <span className="pdf-bar-pages">
          <input
            aria-label="Page"
            inputMode="numeric"
            value={pageDraft ?? String(current)}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setPageDraft(e.target.value.replace(/\D/g, ''))}
            onBlur={() => setPageDraft(null)}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key !== 'Enter') return
              const n = Number(pageDraft)
              if (n >= 1 && n <= count) goTo(n)
              setPageDraft(null)
              e.currentTarget.blur()
            }}
          />
          <span>/ {count || '–'}</span>
        </span>
        <span className="pdf-bar-gap" />
        <button type="button" className="iconbtn" aria-label="Zoom out" title="Zoom out" disabled={zoom <= ZOOMS[0]} onClick={() => stepZoom(-1)}>
          <Minus size={14} />
        </button>
        <button type="button" className="pdf-bar-zoom" title="Fit to width" aria-label={`Zoom ${shownPercent}%, fit to width`} onClick={() => setZoom(1)}>
          {zoom === 1 ? 'Fit' : `${shownPercent}%`}
        </button>
        <button type="button" className="iconbtn" aria-label="Zoom in" title="Zoom in" disabled={zoom >= ZOOMS[ZOOMS.length - 1]} onClick={() => stepZoom(1)}>
          <Plus size={14} />
        </button>
      </div>
      {error && (
        <p className="file-banner error" role="alert">
          Couldn't show this PDF: {error}
        </p>
      )}
      <div className="pdf-body">
        {railOpen && (
          <div ref={rail} className="pdf-rail" aria-label="Pages">
            {doc && sizes?.map((s, i) => <PdfThumb key={i} doc={doc} n={i + 1} size={s} current={current === i + 1} rail={rail} onPick={goTo} />)}
          </div>
        )}
        <div ref={scroller} className="pdf-pages" onScroll={onScroll}>
          {doc && view.live > 0 && sizes?.map((s, i) => <PdfPage key={i} doc={doc} n={i + 1} size={s} width={pageWidth} drawWidth={drawWidth} scroller={scroller} />)}
        </div>
      </div>
    </div>
  )
}
