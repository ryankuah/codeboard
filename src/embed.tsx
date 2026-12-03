// Images and HTML visuals on node cards. Visuals run in an isolated frame served by electron/assets.cjs.
import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ImageOff, Maximize2, X } from 'lucide-react'

const LIMIT = 2000
/** Last known heights, so a card opens at the right size. */
const heights = new Map<string, number>()

function Frame({ src, title, onEscape }: { src: string; title: string; onEscape: (frame: HTMLIFrameElement) => void }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(heights.get(src) ?? 160)
  const escape = useRef(onEscape)
  escape.current = onEscape
  useEffect(() => {
    function message({ source, data }: MessageEvent) {
      const el = frame.current
      if (!el || source !== el.contentWindow || data?.codeboard !== true) return
      if (Number.isFinite(data.height)) {
        const next = Math.min(LIMIT, Math.max(40, data.height))
        heights.set(src, next)
        setHeight(next)
      }
      // The frame receives its own input, so hand canvas gestures back to the canvas.
      if (Number.isFinite(data.zoom) && Number.isFinite(data.x) && Number.isFinite(data.y)) {
        const box = el.getBoundingClientRect()
        el.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true, cancelable: true, ctrlKey: true, deltaY: data.zoom,
          clientX: box.left + box.width * data.x, clientY: box.top + box.height * data.y,
        }))
      }
      if (data.escape === true) escape.current(el)
    }
    window.addEventListener('message', message)
    return () => window.removeEventListener('message', message)
  }, [src])
  return <iframe ref={frame} src={src} title={title} sandbox="allow-scripts" loading="lazy" style={{ height }} />
}

export function Embed({ project, path, id, title }: { project: string; path: string; id: string; title: string }) {
  const [open, setOpen] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { if (open) dialog.current?.showModal() }, [open])
  const file = path.split('/').pop()!
  const name = title || file
  const visual = /\.html$/i.test(path)
  const src = 'plan-asset://plan/' + [project, id, file].map(encodeURIComponent).join('/')
  const expand = (e: React.MouseEvent) => { e.stopPropagation(); setOpen(true) }
  return <span className={'embed ' + (visual ? 'visual' : 'image')}>
    {visual
      ? <Frame key={src} src={src} title={name} onEscape={el => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))} />
      : <img src={src} alt={name} loading="lazy" draggable={false} />}
    <span className="embed-caption"><span>{name}</span>
      <button className="iconbtn" aria-label={'Enlarge ' + name} title="Enlarge" onClick={expand}><Maximize2 size={12} /></button></span>
    {open && createPortal(
      <dialog ref={dialog} className="modal embed-dialog" aria-label={name} onClose={() => setOpen(false)}
        onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget) e.currentTarget.close() }}>
        <div className="modalhead"><span>{name}</span>
          <button className="iconbtn" aria-label="Close" onClick={() => dialog.current?.close()}><X size={17} /></button></div>
        <div className="embed-large">
          {visual ? <Frame src={src} title={name} onEscape={() => dialog.current?.close()} /> : <img src={src} alt={name} />}
        </div>
      </dialog>, document.body)}
  </span>
}

export function MissingEmbed({ title, href }: { title: string; href: string }) {
  return <span className="embed-missing" title={href}><ImageOff size={13} />
    {/^[a-z]+:/i.test(href) ? 'Web images are not loaded' : 'Not in the plan'}: {title || href}</span>
}
