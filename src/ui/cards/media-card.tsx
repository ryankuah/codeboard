// Built-in Image and Video cards. An image card shows its file (or, for older cards, a board asset) with the marks
// drawn on it with the board's tools on top; "Edit image" crops, rotates, resizes and adjusts it (Cropper.js).
import React, { Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Eye, EyeOff, Film, Image as ImageIcon, Layers, SlidersHorizontal } from 'lucide-react'
import { toStoredPath } from '../../core/files'
import { annotationsHidden, annotationsOf } from '../../core/images'
import type { Card } from '../../core/model'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps, CardHeaderProps } from '../card-registry'
import { cardFileUrl } from '../bridge'
import { FileDocBanner, missingDoc, useFileWatch } from '../file-doc'
import {
  AnnotationLayer,
  AnnotationTextEditor,
  editAnnotationText,
  openImageEditor,
  useEditingAnnotation,
  useImageEditorOpen,
  useLiveAnnotation,
} from '../image-annotations'
import { imageFileOf, isLocalImage } from '../image-flatten'
import { resolveAssetUrl } from '../rich'
import { FileHeaderActions, useCardPath } from './file-cards'

const ImageEditor = React.lazy(() => import('../image-editor'))

/** Largest size of a w×h picture that fits the box without enlarging it. */
function fitInside(natural: { w: number; h: number }, box: { w: number; h: number }): { w: number; h: number } {
  const scale = Math.min(1, box.w / natural.w, box.h / natural.h)
  return { w: Math.max(1, Math.floor(natural.w * scale)), h: Math.max(1, Math.floor(natural.h * scale)) }
}

/** Room for the picture: the card's width, and its height when the card is sized (else up to 380px). */
function useAvailableBox(ref: React.RefObject<HTMLElement | null>): { w: number; h: number } | undefined {
  const [box, setBox] = useState<{ w: number; h: number }>()
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => {
      const cs = getComputedStyle(el)
      const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight)
      const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)
      const sized = Boolean(el.closest('.rf-card.sized'))
      const next = { w: Math.max(1, el.clientWidth - padX), h: sized ? Math.max(1, el.clientHeight - padY) : 380 }
      setBox((old) => (old && old.w === next.w && old.h === next.h ? old : next))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
  return box
}

function useImageSrc(card: Card, projectId: string, codebasePath: string | undefined) {
  const abs = useCardPath(card, codebasePath)
  const w = useFileWatch(abs)
  if (abs) return { abs, status: w.status, src: w.status === 'ready' ? `${cardFileUrl(abs)}?v=${w.version}` : '' }
  return { abs, status: 'ready' as const, src: card.asset ? resolveAssetUrl(projectId, card.asset) : '' }
}

function ImageCardBody({ board, card, codebasePath, actions }: CardBodyProps) {
  const { abs, status, src } = useImageSrc(card, board.projectId, codebasePath)
  const previewRef = useRef<HTMLDivElement>(null)
  const box = useAvailableBox(previewRef)
  // The picture's natural size, kept with the src it was measured from (a new src is measured again when it loads).
  const [measured, setMeasured] = useState<{ src: string; w: number; h: number }>()
  const natural = measured?.src === src ? measured : undefined
  const stage = natural && box ? fitInside(natural, box) : undefined
  const marks = annotationsOf(card)
  const hidden = annotationsHidden(card)
  const live = useLiveAnnotation(card.id)
  const editingId = useEditingAnnotation(card.id)
  const editing = editingId ? marks.find((m) => m.id === editingId) : undefined
  const editorOpen = useImageEditorOpen(card.id)
  const [editorFile, setEditorFile] = useState<string>()

  useEffect(() => {
    if (!editorOpen) return setEditorFile(undefined)
    let alive = true
    void imageFileOf(card, board.projectId, codebasePath).then((p) => alive && setEditorFile(p))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editorOpen])

  const commitText = (text: string) => {
    if (!editingId) return
    editAnnotationText(null)
    if (text) actions.updateAnnotation?.(card.id, editingId, { text })
    else actions.removeAnnotations?.(card.id, [editingId])
  }

  return (
    <div ref={previewRef} className="rf-media-preview image-card" aria-label={card.title}>
      {status === 'missing' && <FileDocBanner doc={missingDoc} absPath={abs} onRelink={() => actions.relinkFile?.(card.id)} />}
      {src && (
        <div className={`image-stage${stage ? ' fitted' : ''}`} data-annotate-card={card.id} style={stage ? { width: stage.w, height: stage.h } : undefined}>
          <img
            src={src}
            alt={card.title}
            draggable={false}
            onLoad={(e) => setMeasured({ src, w: e.currentTarget.naturalWidth || 1, h: e.currentTarget.naturalHeight || 1 })}
          />
          {natural && ((marks.length > 0 && !hidden) || live) && (
            <AnnotationLayer shapes={hidden ? [] : marks} width={natural.w} height={natural.h} hideId={editingId} live={live} />
          )}
          {editing && stage && <AnnotationTextEditor key={editing.id} shape={editing} stageWidth={stage.w} onCommit={commitText} />}
        </div>
      )}
      {editorOpen && editorFile && (
        <Suspense fallback={null}>
          <ImageEditor
            absPath={editorFile}
            title={card.title}
            hasMarks={marks.length > 0}
            onClose={() => openImageEditor(null)}
            onSaved={(written) => {
              openImageEditor(null)
              actions.updateCardProps(card.id, { file: toStoredPath(codebasePath, written) })
            }}
          />
        </Suspense>
      )}
    </div>
  )
}

function ImageHeaderActions(props: CardHeaderProps) {
  const { card, actions } = props
  const marks = annotationsOf(card)
  const hidden = annotationsHidden(card)
  const local = isLocalImage(card)
  return (
    <>
      <FileHeaderActions {...props} />
      {marks.length > 0 && (
        <button
          type="button"
          className={`rf-pill-btn${hidden ? '' : ' on'}`}
          title={hidden ? 'Show the marks drawn on this image' : 'Hide the marks (hidden marks are not sent to agents)'}
          aria-pressed={!hidden}
          onClick={() => actions.updateCardProps(card.id, { annotationsHidden: !hidden })}
        >
          {hidden ? <EyeOff size={11} /> : <Eye size={11} />}
          <span>{hidden ? 'Show marks' : 'Hide marks'}</span>
        </button>
      )}
      {marks.length > 0 && !hidden && local && (
        <button
          type="button"
          className="rf-pill-btn"
          title="Save a copy of the picture with the marks drawn in"
          onClick={() => actions.flattenImage?.(card.id)}
        >
          <Layers size={11} />
          <span>Flatten</span>
        </button>
      )}
      {local && (
        <button type="button" className="rf-pill-btn" title="Crop, rotate, flip, resize and adjust" onClick={() => openImageEditor(card.id)}>
          <SlidersHorizontal size={11} />
          <span>Edit image</span>
        </button>
      )}
    </>
  )
}

/** A video file (shown where it lives, streamed by range), or an older card's copy in the board's assets. */
function VideoCardBody({ board, card, codebasePath, active, actions }: CardBodyProps) {
  const { abs, status, src } = useImageSrc(card, board.projectId, codebasePath)
  return (
    <div className="rf-media-preview" aria-label={card.title}>
      {status === 'missing' && <FileDocBanner doc={missingDoc} absPath={abs} onRelink={() => actions.relinkFile?.(card.id)} />}
      {src && <video src={src} controls={active} className="nodrag" />}
    </div>
  )
}

registerCardUI({
  kind: 'image',
  addMenu: { label: 'Image or video', hint: 'Pick files from disk', order: 60, keywords: 'picture photo media file audio sound music' },
  iconClass: 'media',
  icon: (size = 13) => <ImageIcon size={size} className="item-icon media" />,
  HeaderActions: ImageHeaderActions,
  Body: ImageCardBody,
})

registerCardUI({
  kind: 'video',
  iconClass: 'media',
  icon: (size = 13) => <Film size={size} className="item-icon media" />,
  HeaderActions: FileHeaderActions,
  Body: VideoCardBody,
})
