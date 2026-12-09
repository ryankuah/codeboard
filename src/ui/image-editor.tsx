// "Edit image": crop (with aspect presets), rotate, flip, resize, filters and brightness / contrast. Cropping,
// rotating and flipping use Cropper.js (MIT); the adjustments are canvas filters applied when the picture is written.
// Loaded only when opened. Saving writes a new file next to the original by default; overwriting the original asks
// first. The image card's watcher shows the result.
import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import Cropper from 'cropperjs'
import 'cropperjs/dist/cropper.css'
import { FlipHorizontal2, FlipVertical2, RotateCcw, RotateCw, Undo2 } from 'lucide-react'
import { baseName, dirName, extOf, titleFromPath } from '../core/files'
import { cardFiles } from './bridge'
import { blobToBase64 } from './file-doc'
import { readImageBlob } from './image-flatten'

/** Formats written back as they are; anything else (GIF, BMP, AVIF) is saved as a new PNG. */
const WRITABLE: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }

const ASPECTS: Array<{ label: string; ratio: number | 'original' | null }> = [
  { label: 'Free', ratio: null },
  { label: 'Original', ratio: 'original' },
  { label: '1:1', ratio: 1 },
  { label: '4:3', ratio: 4 / 3 },
  { label: '16:9', ratio: 16 / 9 },
  { label: '9:16', ratio: 9 / 16 },
]

const FILTERS: Array<{ label: string; css: string }> = [
  { label: 'None', css: '' },
  { label: 'Black & white', css: 'grayscale(1)' },
  { label: 'Sepia', css: 'sepia(0.85)' },
  { label: 'Vivid', css: 'saturate(1.5) contrast(1.08)' },
  { label: 'Faded', css: 'saturate(0.7) contrast(0.88) brightness(1.06)' },
]

type Adjust = { brightness: number; contrast: number; saturation: number; filter: string }
const NO_ADJUST: Adjust = { brightness: 100, contrast: 100, saturation: 100, filter: '' }

/** The adjustments as a CSS / canvas filter ('none' when there are none). */
function filterCss(a: Adjust): string {
  const parts = [
    a.brightness !== 100 ? `brightness(${a.brightness / 100})` : '',
    a.contrast !== 100 ? `contrast(${a.contrast / 100})` : '',
    a.saturation !== 100 ? `saturate(${a.saturation / 100})` : '',
    a.filter,
  ].filter(Boolean)
  return parts.length ? parts.join(' ') : 'none'
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/**
 * Turn the picture, fit all of it in the editor and crop to all of it. Cropper otherwise keeps the old crop box, and
 * won't shrink the picture below that box, so the box is cleared first.
 */
function turnAndFit(c: Cropper, degrees: number) {
  c.clear()
  c.rotate(degrees)
  const box = c.getContainerData()
  const canvas = c.getCanvasData()
  const scale = Math.min(box.width / canvas.width, box.height / canvas.height)
  const w = canvas.width * scale
  const h = canvas.height * scale
  c.setCanvasData({ left: (box.width - w) / 2, top: (box.height - h) / 2, width: w, height: h })
  const fitted = c.getCanvasData()
  c.crop()
  c.setCropBoxData({ left: fitted.left, top: fitted.top, width: fitted.width, height: fitted.height })
}

export type ImageEditorProps = {
  /** The picture's file. */
  absPath: string
  title: string
  /** The card has marks drawn on it (they stay put on the card; a crop or rotation moves the picture under them). */
  hasMarks?: boolean
  /** A file was written: `replaced` when it was the original. */
  onSaved(absPath: string, replaced: boolean): void
  onClose(): void
}

export default function ImageEditor({ absPath, title, hasMarks, onSaved, onClose }: ImageEditorProps) {
  const [src, setSrc] = useState<string>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [aspect, setAspect] = useState('Free')
  const [adjust, setAdjust] = useState<Adjust>(NO_ADJUST)
  /** The crop in the picture's pixels, and the width it will be written at (null: as cropped). */
  const [crop, setCrop] = useState({ w: 0, h: 0 })
  const [outW, setOutW] = useState<number | null>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const cropper = useRef<Cropper | null>(null)
  const ext = extOf(absPath)
  const mime = WRITABLE[ext] ?? 'image/png'
  const outExt = WRITABLE[ext] ? ext : 'png'
  const size = outW && crop.w ? { w: outW, h: Math.max(1, Math.round((outW * crop.h) / crop.w)) } : crop

  useEffect(() => {
    // A blob: URL from bytes read by main: same-origin, so the cropped canvas can be exported.
    let url = ''
    let alive = true
    readImageBlob(absPath).then(
      (blob) => {
        if (!alive) return
        url = URL.createObjectURL(blob)
        setSrc(url)
      },
      (e) => alive && setError(errorText(e)),
    )
    return () => {
      alive = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [absPath])

  useEffect(() => {
    const img = imgRef.current
    if (!src || !img) return
    const c = new Cropper(img, {
      viewMode: 1,
      autoCropArea: 1,
      dragMode: 'crop',
      checkCrossOrigin: false,
      toggleDragModeOnDblclick: false,
      crop: (e) => setCrop({ w: Math.round(e.detail.width), h: Math.round(e.detail.height) }),
    })
    cropper.current = c
    return () => {
      c.destroy()
      cropper.current = null
    }
  }, [src])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || busy) return
      e.stopPropagation()
      if (confirming) setConfirming(false)
      else onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [busy, confirming, onClose])

  const pickAspect = (label: string, ratio: number | 'original' | null) => {
    const c = cropper.current
    if (!c) return
    setAspect(label)
    if (ratio === 'original') {
      const d = c.getImageData()
      const turned = Math.abs((c.getData().rotate ?? 0) % 180) === 90
      c.setAspectRatio(turned ? d.naturalHeight / d.naturalWidth : d.naturalWidth / d.naturalHeight)
    } else c.setAspectRatio(ratio ?? NaN)
  }

  const turn = (degrees: number) => {
    const c = cropper.current
    if (c) turnAndFit(c, degrees)
  }

  const flip = (axis: 'x' | 'y') => {
    const c = cropper.current
    if (!c) return
    const d = c.getData()
    if (axis === 'x') c.scaleX(-(d.scaleX ?? 1))
    else c.scaleY(-(d.scaleY ?? 1))
  }

  const reset = () => {
    cropper.current?.reset()
    cropper.current?.setAspectRatio(NaN)
    setAspect('Free')
    setAdjust(NO_ADJUST)
    setOutW(null)
  }

  /** The edited picture's bytes (base64). */
  const edited = async (): Promise<string> => {
    const c = cropper.current
    if (!c) throw new Error('The picture is still loading.')
    const css = filterCss(adjust)
    const canvas = c.getCroppedCanvas({
      ...(outW ? { width: size.w, height: size.h } : {}),
      imageSmoothingQuality: 'high',
      ...(mime === 'image/jpeg' ? { fillColor: '#fff' } : {}),
      beforeDraw: (ctx) => {
        if (css !== 'none') ctx.filter = css
      },
    })
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, 0.92))
    if (!blob) throw new Error("Couldn't encode the edited picture.")
    return blobToBase64(blob)
  }

  const save = async (overwrite: boolean) => {
    setBusy(true)
    setError('')
    try {
      const base64 = await edited()
      if (overwrite) {
        await cardFiles.writeBase64(absPath, base64, { notify: true })
        onSaved(absPath, true)
      } else {
        const created = await cardFiles.createFile({ dir: dirName(absPath), stem: `${titleFromPath(absPath)} edited`, ext: outExt, base64 })
        onSaved(created.path, false)
      }
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
      setConfirming(false)
    }
  }

  const slider = (key: 'brightness' | 'contrast' | 'saturation', label: string) => (
    <label className="image-editor-slider">
      <span>{label}</span>
      <input
        type="range"
        min={0}
        max={200}
        value={adjust[key]}
        onChange={(e) => setAdjust((a) => ({ ...a, [key]: Number(e.target.value) }))}
        onDoubleClick={() => setAdjust((a) => ({ ...a, [key]: 100 }))}
      />
      <output>{adjust[key]}%</output>
    </label>
  )

  return createPortal(
    <div className="image-editor-backdrop" role="presentation" onPointerDown={(e) => e.stopPropagation()}>
      <div className="image-editor" role="dialog" aria-modal="true" aria-label={`Edit ${title}`}>
        <div className="image-editor-head">
          <span className="image-editor-title">Edit image · {baseName(absPath)}</span>
          <div className="image-editor-actions">
            {confirming ? (
              <>
                <span className="image-editor-warn">Replace {baseName(absPath)}? The original picture is lost.</span>
                <button type="button" className="action secondary" disabled={busy} onClick={() => setConfirming(false)}>
                  Keep original
                </button>
                <button type="button" className="action danger" disabled={busy} onClick={() => void save(true)}>
                  Replace original
                </button>
              </>
            ) : (
              <>
                <button type="button" className="action secondary" disabled={busy} onClick={onClose}>
                  Cancel
                </button>
                {WRITABLE[ext] && (
                  <button type="button" className="action secondary" disabled={busy || !src} onClick={() => setConfirming(true)}>
                    Overwrite original…
                  </button>
                )}
                <button type="button" className="action" disabled={busy || !src} onClick={() => void save(false)}>
                  {busy ? 'Saving…' : 'Save as new file'}
                </button>
              </>
            )}
          </div>
        </div>
        {hasMarks && (
          <p className="file-banner info" role="status">
            The marks on this card stay where they are: after a crop or rotation, check they still point at the right place.
          </p>
        )}
        {error && (
          <p className="file-banner error" role="alert">
            {error}
          </p>
        )}
        <div className="image-editor-tools" role="toolbar" aria-label="Image tools">
          <div className="image-editor-group" role="group" aria-label="Crop shape">
            {ASPECTS.map((a) => (
              <button
                key={a.label}
                type="button"
                className={`rf-pill-btn${aspect === a.label ? ' on' : ''}`}
                aria-pressed={aspect === a.label}
                onClick={() => pickAspect(a.label, a.ratio)}
              >
                {a.label}
              </button>
            ))}
          </div>
          <div className="image-editor-group" role="group" aria-label="Rotate and flip">
            <button type="button" className="iconbtn" aria-label="Rotate left" title="Rotate left" onClick={() => turn(-90)}>
              <RotateCcw size={15} />
            </button>
            <button type="button" className="iconbtn" aria-label="Rotate right" title="Rotate right" onClick={() => turn(90)}>
              <RotateCw size={15} />
            </button>
            <button type="button" className="iconbtn" aria-label="Flip horizontally" title="Flip horizontally" onClick={() => flip('x')}>
              <FlipHorizontal2 size={15} />
            </button>
            <button type="button" className="iconbtn" aria-label="Flip vertically" title="Flip vertically" onClick={() => flip('y')}>
              <FlipVertical2 size={15} />
            </button>
            <button type="button" className="iconbtn" aria-label="Start over" title="Start over" onClick={reset}>
              <Undo2 size={15} />
            </button>
          </div>
          <div className="image-editor-group" role="group" aria-label="Size">
            <label className="image-editor-size">
              <span>W</span>
              <input
                type="number"
                min={1}
                aria-label="Width in pixels"
                value={size.w || ''}
                onChange={(e) => setOutW(Number(e.target.value) > 0 ? Math.round(Number(e.target.value)) : null)}
              />
            </label>
            <label className="image-editor-size">
              <span>H</span>
              <input
                type="number"
                min={1}
                aria-label="Height in pixels"
                value={size.h || ''}
                onChange={(e) => {
                  const h = Number(e.target.value)
                  setOutW(h > 0 && crop.h ? Math.max(1, Math.round((h * crop.w) / crop.h)) : null)
                }}
              />
            </label>
            {outW !== null && (
              <button type="button" className="rf-pill-btn" title="Write the crop at its own size" onClick={() => setOutW(null)}>
                As cropped
              </button>
            )}
          </div>
        </div>
        <div className="image-editor-tools" role="group" aria-label="Adjust">
          {slider('brightness', 'Brightness')}
          {slider('contrast', 'Contrast')}
          {slider('saturation', 'Saturation')}
          <label className="image-editor-slider">
            <span>Filter</span>
            <select value={adjust.filter} onChange={(e) => setAdjust((a) => ({ ...a, filter: e.target.value }))}>
              {FILTERS.map((f) => (
                <option key={f.label} value={f.css}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="image-editor-body" style={{ '--edit-filter': filterCss(adjust) } as React.CSSProperties}>
          {src && <img ref={imgRef} src={src} alt={title} className="image-editor-source" />}
        </div>
      </div>
    </div>,
    document.body,
  )
}
