// A .pptx drawn in the browser with pptx-preview: every slide stacked in a scrolling list, sized to the card's width.
// View-only: agents edit the deck, and the card redraws when the file changes.
import React, { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { init } from 'pptx-preview'
import { cardFiles } from './bridge'

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out.buffer
}

export default function PptxViewer({ absPath, version, interactive, onError }: { absPath: string; version: number; interactive: boolean; onError(message: string): void }) {
  const host = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [busy, setBusy] = useState(true)
  const [file, setFile] = useState<ArrayBuffer | null>(null)

  // Follow the card's width (rounded, so small resizes don't redraw every slide).
  useEffect(() => {
    const el = host.current
    if (!el) return
    let t: number | undefined
    const ro = new ResizeObserver(([e]) => {
      window.clearTimeout(t)
      const w = Math.round(e.contentRect.width / 20) * 20
      t = window.setTimeout(() => setWidth((old) => (old === w ? old : w)), 120)
    })
    ro.observe(el)
    return () => {
      window.clearTimeout(t)
      ro.disconnect()
    }
  }, [])

  // Read the deck whenever the file changes.
  useEffect(() => {
    let alive = true
    setBusy(true)
    cardFiles
      .read(absPath, true)
      .then((r) => {
        if (!alive) return
        if (!r.exists || !r.base64) throw new Error('File not found')
        setFile(base64ToArrayBuffer(r.base64))
      })
      .catch((e) => alive && onError(e instanceof Error ? e.message : String(e)))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [absPath, version])

  // Draw it.
  useEffect(() => {
    const el = host.current
    if (!el || !file || width < 40) return
    let alive = true
    el.replaceChildren()
    const slideWidth = width - 24
    const viewer = init(el, { width: slideWidth, height: Math.round((slideWidth * 9) / 16), mode: 'list' })
    viewer
      .preview(file.slice(0))
      .then(() => alive && setBusy(false))
      .catch((e: unknown) => alive && onError(e instanceof Error ? e.message : String(e)))
    return () => {
      alive = false
      try {
        viewer.destroy()
      } catch {
        /* already gone */
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, width])

  return (
    <div className={`pptx-viewer${interactive ? '' : ' passive'}`}>
      {busy && (
        <p className="file-card-empty pptx-viewer-loading">
          <Loader2 size={14} className="spin" /> Rendering slides…
        </p>
      )}
      <div ref={host} className="pptx-viewer-slides" aria-label="Slides" />
    </div>
  )
}
