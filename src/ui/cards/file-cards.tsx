// File-backed cards: each is a view of a real file (the card stores only its path). Code and text in CodeMirror,
// PDFs in a pdf.js viewer, spreadsheets in Univer, Word documents in SuperDoc, and slides as a preview.
// Formats are picked by extension through the card registry (src/core/cards.ts), one entry per format.
import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { Braces, ExternalLink, File as FileIcon, FileAudio, FileSpreadsheet, FileText, FileType2, FolderOpen, Loader2, Presentation } from 'lucide-react'
import { getCardCore } from '../../core/cards'
import { baseName, cardAbsPath, extOf, fileLockOf, isAbsolutePath, resolveFilePath } from '../../core/files'
import type { Board, Card } from '../../core/model'
import { cardKind } from '../../core/model'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps, CardHeaderProps } from '../card-registry'
import { boardStore, cardFileUrl, cardFiles } from '../bridge'
import type { SheetData } from '../bridge'
import { CodeEditor } from '../code-editor'
import { binaryIO, FileDocBanner, missingDoc, textIO, useFileDoc, useFileWatch } from '../file-doc'
import type { FileDocIO } from '../file-doc'
import { cellsOf } from '../../core/drag'
import { escapeHtml } from '../../core/html'
import { markdownImages, rewriteMarkdownImages } from '../../core/images'
import { selectDropTarget, useDropTarget } from '../drop-targets'
import type { SheetApi } from '../sheet-editor'
import type { DocxApi } from '../docx-editor'

const SheetEditor = React.lazy(() => import('../sheet-editor'))
const DocxEditor = React.lazy(() => import('../docx-editor'))
const PdfViewer = React.lazy(() => import('../pdf-viewer'))
const PptxViewer = React.lazy(() => import('../pptx-viewer'))

/** The card's file as an absolute path. */
export function useCardPath(card: Card, codebasePath: string | undefined): string | undefined {
  const file = (card.props as { file?: string } | undefined)?.file
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => cardAbsPath(card, codebasePath), [file, codebasePath])
}

/** "Being edited by <thread>": a running agent turn references this binary file, so the card is read-only. */
function lockedByOf(board: Board, card: Card): string | undefined {
  return getCardCore(cardKind(card)).files?.lockable ? fileLockOf(board, card.id)?.title : undefined
}

/** Header chip with the file name; click reveals the file in Finder. */
export function FileHeaderActions({ card, codebasePath }: CardHeaderProps) {
  const abs = cardAbsPath(card, codebasePath)
  if (!abs) return null
  return (
    <button
      type="button"
      className="rf-pill-btn file-chip"
      title={`${abs}\nShow in Finder`}
      aria-label={`Show ${baseName(abs)} in Finder`}
      onClick={() => void cardFiles.reveal(abs).catch(() => {})}
    >
      <FolderOpen size={11} />
      <span>{baseName(abs)}</span>
    </button>
  )
}

function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <p className="file-card-empty">
      <Loader2 size={14} className="spin" /> {label}
    </p>
  )
}

/** Unsaved edits are saved when the card is deselected, not only after the typing pause. */
export function useFlushOnBlur(active: boolean, flush: () => Promise<void>) {
  useEffect(() => {
    if (!active) void flush()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])
}

// ─── Code and other text ───

function CodeCardBody({ card, codebasePath, active, actions }: CardBodyProps) {
  const abs = useCardPath(card, codebasePath)
  const doc = useFileDoc(abs, textIO)
  useFlushOnBlur(active, doc.flush)
  return (
    <div className={`file-card code-card nodrag${active ? ' nowheel' : ''}`}>
      <FileDocBanner doc={doc} absPath={abs} onRelink={() => actions.relinkFile?.(card.id)} />
      {doc.status === 'loading' && <Loading />}
      {doc.status === 'ready' && doc.content !== undefined && (
        <CodeEditor value={doc.content} version={doc.version} ext={extOf(abs ?? '')} editable={active} label={`${card.title} source`} onChange={doc.change} />
      )}
    </div>
  )
}

// ─── PDF ───

function PdfCardBody({ card, codebasePath, active, isCanvasDragging, actions }: CardBodyProps) {
  const abs = useCardPath(card, codebasePath)
  const w = useFileWatch(abs)
  return (
    <div className={`file-card pdf-card nodrag${active ? ' nowheel' : ''}`}>
      {w.status === 'missing' && <FileDocBanner doc={missingDoc} absPath={abs} onRelink={() => actions.relinkFile?.(card.id)} />}
      {w.status === 'loading' && <Loading />}
      {w.status === 'ready' && abs && (
        <Suspense fallback={<Loading />}>
          <PdfViewer absPath={abs} version={w.version} interactive={active && !isCanvasDragging} />
        </Suspense>
      )}
    </div>
  )
}

// ─── Slides (.pptx): a preview; agents do the editing ───
// Drawn in the browser with pptx-preview; if a deck can't be drawn, the card shows its text instead.

function SlidesCardBody({ card, codebasePath, active, isCanvasDragging, actions }: CardBodyProps) {
  const abs = useCardPath(card, codebasePath)
  const w = useFileWatch(abs)
  // The deck's text, once drawing it failed (cleared when the file changes, so the next version gets a fresh try).
  const [outline, setOutline] = useState<string | null>(null)
  useEffect(() => setOutline(null), [abs, w.version])
  return (
    <div className={`file-card slides-card nodrag${active ? ' nowheel' : ''}`}>
      {w.status === 'missing' && <FileDocBanner doc={missingDoc} absPath={abs} onRelink={() => actions.relinkFile?.(card.id)} />}
      {w.status === 'loading' && <Loading label="Rendering slides…" />}
      {w.status === 'ready' && abs && outline === null && (
        <Suspense fallback={<Loading label="Rendering slides…" />}>
          <PptxViewer
            absPath={abs}
            version={w.version}
            interactive={active && !isCanvasDragging}
            onError={() => {
              void cardFiles.fileText(abs, 0, 20000).then(
                (t) => setOutline(t.text),
                () => setOutline(''),
              )
            }}
          />
        </Suspense>
      )}
      {w.status === 'ready' && outline !== null && (
        <div className="slides-fallback">
          <p className="file-banner info" role="status">
            <Presentation size={13} />
            <span>Couldn&apos;t draw these slides. Agents can still read and edit the deck.</span>
          </p>
          {outline && <pre className="slides-outline">{outline}</pre>}
        </div>
      )}
    </div>
  )
}

// ─── Spreadsheets (.xlsx, .csv) ───

const sheetIO: FileDocIO<SheetData> = {
  async load(p) {
    const st = await cardFiles.stat(p)
    if (!st.exists) return null
    const r = await cardFiles.sheetRead(p)
    return { content: { sheets: r.sheets }, hash: r.hash }
  },
  async save(p, content) {
    return cardFiles.sheetWrite(p, content)
  },
}

function SheetCardBody({ board, card, codebasePath, active, isCanvasDragging, actions }: CardBodyProps) {
  const abs = useCardPath(card, codebasePath)
  const lockedBy = lockedByOf(board, card)
  const doc = useFileDoc(abs, sheetIO, { locked: Boolean(lockedBy) })
  useFlushOnBlur(active, doc.flush)
  const interactive = active && !isCanvasDragging
  // Reply tables, CSV and lists dropped here fill cells from the selected one (A1 if none).
  const api = useRef<SheetApi | null>(null)
  useDropTarget(card.id, {
    accepts: (p) =>
      p.kind === 'content' && p.content.type !== 'image' && doc.status === 'ready' && !doc.conflict && !lockedBy && api.current ? `Fill cells in ${card.title}` : null,
    drop: (p) => {
      if (p.kind !== 'content' || !api.current || doc.status !== 'ready' || doc.conflict || lockedBy) return
      const rows = cellsOf(p.content)
      if (!rows.length) return
      selectDropTarget(card.id)
      api.current.insertCells(rows)
    },
  })
  return (
    <div className={`file-card sheet-card nodrag${active ? ' nowheel' : ''}${interactive ? '' : ' passive'}`}>
      <FileDocBanner doc={doc} absPath={abs} lockedBy={lockedBy} onRelink={() => actions.relinkFile?.(card.id)} />
      {doc.status === 'loading' && <Loading />}
      {doc.status === 'ready' && doc.content && (
        <Suspense fallback={<Loading label="Loading spreadsheet…" />}>
          <SheetEditor data={doc.content} version={doc.version} editable={active && !lockedBy} onChange={doc.change} onApi={(a) => (api.current = a)} />
        </Suspense>
      )}
    </div>
  )
}

// ─── Word documents (.docx) ───

/** Widest a dropped picture goes into a Word page (about the text width of a letter page). */
const WORD_PICTURE_MAX_W = 600
const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
}
const escapeAttr = (s: string) => escapeHtml(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;')

/** A picture file as a data URL with its size, for embedding in a Word document. */
async function pictureData(abs: string): Promise<{ src: string; width: number; height: number } | undefined> {
  try {
    const mime = IMAGE_MIME[extOf(abs)]
    if (!mime) return undefined
    const r = await cardFiles.read(abs, true)
    if (!r.exists || !r.base64) return undefined
    const src = `data:${mime};base64,${r.base64}`
    const size = await new Promise<{ width: number; height: number }>((resolve) => {
      const img = new Image()
      img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight })
      img.onerror = () => resolve({ width: 0, height: 0 })
      img.src = src
    })
    return { src, ...size }
  } catch {
    return undefined
  }
}

function pictureHtml(pic: { src: string; width: number; height: number }, alt: string): string {
  const scale = pic.width > WORD_PICTURE_MAX_W ? WORD_PICTURE_MAX_W / pic.width : 1
  const size = pic.width ? ` width="${Math.round(pic.width * scale)}" height="${Math.round(pic.height * scale)}"` : ''
  return `<p><img src="${escapeAttr(pic.src)}" alt="${escapeAttr(alt)}"${size}></p>`
}

function DocxCardBody({ board, card, codebasePath, active, isCanvasDragging, actions }: CardBodyProps) {
  const abs = useCardPath(card, codebasePath)
  const lockedBy = lockedByOf(board, card)
  // Exporting DOCX is heavier than serializing text: wait a little longer after typing stops.
  const doc = useFileDoc(abs, binaryIO, { locked: Boolean(lockedBy), saveAfterMs: 1200 })
  useFlushOnBlur(active, doc.flush)
  const interactive = active && !isCanvasDragging
  // Reply text and pictures, image cards (moved in) and pictures from Finder go in at the cursor, or at the end.
  const api = useRef<DocxApi | null>(null)
  const canDropRef = useRef(false)
  canDropRef.current = doc.status === 'ready' && !doc.conflict && !lockedBy
  const toAbs = (f: string) => (isAbsolutePath(f) || !codebasePath ? f : resolveFilePath(codebasePath, f))
  useDropTarget(card.id, {
    accepts: (p) => {
      if (!canDropRef.current || !api.current) return null
      if (p.kind === 'content') return `Insert into ${card.title}`
      if (p.kind === 'card') return cardKind(p.card) === 'image' && actions.takeImageCard ? `Move into ${card.title}` : null
      if (p.kind === 'files') return p.mimeTypes.length > 0 && p.mimeTypes.every((t) => t.startsWith('image/')) ? `Insert into ${card.title}` : null
      return null
    },
    drop: async (p) => {
      const insert = (c: Parameters<DocxApi['insert']>[0]) => {
        if (!canDropRef.current || !api.current?.insert(c)) return false
        selectDropTarget(card.id)
        return true
      }
      if (p.kind === 'content') {
        if (p.content.type === 'code') {
          insert({ text: p.content.code })
          return
        }
        // Pictures are embedded in the document, so they go in as data.
        const links = new Map<string, string>()
        await Promise.all(
          markdownImages(p.content.markdown).map(async (img) => {
            const r = await boardStore.resolveImageSrc(board.projectId, img.src).catch(() => undefined)
            const data = r && 'file' in r ? await pictureData(toAbs(r.file)) : undefined
            if (data) links.set(img.src, data.src)
          }),
        )
        const md = links.size ? rewriteMarkdownImages(p.content.markdown, (img) => links.get(img.src)) : p.content.markdown
        insert({ markdown: md })
      } else if (p.kind === 'card') {
        await actions.takeImageCard?.(p.card.id, async (img) => {
          const pic = img.file ? await pictureData(toAbs(img.file)) : img.url ? { src: img.url, width: 0, height: 0 } : undefined
          return Boolean(pic && insert({ html: pictureHtml(pic, img.alt) }))
        })
      } else if (p.kind === 'files') {
        const pics = await Promise.all((p.paths ?? []).map(async (f) => ({ pic: await pictureData(f), alt: baseName(f).replace(/\.[^.]+$/, '') })))
        const html = pics.filter((x) => x.pic).map((x) => pictureHtml(x.pic!, x.alt)).join('')
        if (html) insert({ html })
      }
    },
  })
  return (
    <div className={`file-card docx-card nodrag${active ? ' nowheel' : ''}${interactive ? '' : ' passive'}`}>
      <FileDocBanner doc={doc} absPath={abs} lockedBy={lockedBy} onRelink={() => actions.relinkFile?.(card.id)} />
      {doc.status === 'loading' && <Loading />}
      {doc.status === 'ready' && doc.content !== undefined && (
        <Suspense fallback={<Loading label="Loading document…" />}>
          <DocxEditor
            base64={doc.content}
            version={doc.version}
            name={baseName(abs ?? 'document.docx')}
            editable={active && !lockedBy}
            onChange={doc.change}
            onApi={(a) => (api.current = a)}
          />
        </Suspense>
      )}
    </div>
  )
}

registerCardUI({
  kind: 'code',
  iconClass: 'code',
  icon: (size = 13) => <Braces size={size} className="item-icon code" />,
  HeaderActions: FileHeaderActions,
  Body: CodeCardBody,
})

registerCardUI({
  kind: 'pdf',
  iconClass: 'pdf',
  icon: (size = 13) => <FileType2 size={size} className="item-icon pdf" />,
  HeaderActions: FileHeaderActions,
  Body: PdfCardBody,
})

registerCardUI({
  kind: 'sheet',
  addMenu: { label: 'Sheet', hint: 'Spreadsheet (.xlsx)', order: 41, keywords: 'spreadsheet excel xlsx csv table grid', section: 'new' },
  iconClass: 'sheet',
  icon: (size = 13) => <FileSpreadsheet size={size} className="item-icon sheet" />,
  HeaderActions: FileHeaderActions,
  Body: SheetCardBody,
})

registerCardUI({
  kind: 'docx',
  iconClass: 'docx',
  icon: (size = 13) => <FileText size={size} className="item-icon docx" />,
  HeaderActions: FileHeaderActions,
  Body: DocxCardBody,
})

registerCardUI({
  kind: 'slides',
  iconClass: 'slides',
  icon: (size = 13) => <Presentation size={size} className="item-icon slides" />,
  HeaderActions: FileHeaderActions,
  Body: SlidesCardBody,
})

// ─── Audio ───

function AudioCardBody({ card, codebasePath, active, actions }: CardBodyProps) {
  const abs = useCardPath(card, codebasePath)
  const w = useFileWatch(abs)
  return (
    <div className="file-card audio-card nodrag">
      {w.status === 'missing' && <FileDocBanner doc={missingDoc} absPath={abs} onRelink={() => actions.relinkFile?.(card.id)} />}
      {w.status === 'loading' && <Loading />}
      {w.status === 'ready' && abs && <audio src={`${cardFileUrl(abs)}?v=${w.version}`} controls={active} aria-label={card.title} />}
    </div>
  )
}

// ─── Any other file: what it is, and a button to open it in the app the system uses for it ───

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

function GenericFileCardBody({ card, codebasePath, actions }: CardBodyProps) {
  const abs = useCardPath(card, codebasePath)
  const w = useFileWatch(abs)
  const [info, setInfo] = useState<{ size?: number; mtimeMs?: number }>()
  useEffect(() => {
    if (!abs) return
    let alive = true
    void cardFiles.stat(abs).then(
      (st) => alive && setInfo(st.exists ? { size: st.size, mtimeMs: st.mtimeMs } : undefined),
      () => {},
    )
    return () => {
      alive = false
    }
  }, [abs, w.version])
  const ext = extOf(abs ?? '').toUpperCase()
  return (
    <div className="file-card generic-file-card nodrag">
      {w.status === 'missing' && <FileDocBanner doc={missingDoc} absPath={abs} onRelink={() => actions.relinkFile?.(card.id)} />}
      <div className="generic-file">
        <span className="generic-file-icon" aria-hidden="true">
          <FileIcon size={26} />
          {ext && <span className="generic-file-ext">{ext.slice(0, 5)}</span>}
        </span>
        <span className="generic-file-name">{abs ? baseName(abs) : card.title}</span>
        {info && (
          <span className="generic-file-meta">
            {info.size !== undefined ? formatBytes(info.size) : ''}
            {info.mtimeMs ? ` · modified ${new Date(info.mtimeMs).toLocaleString()}` : ''}
          </span>
        )}
        {abs && w.status !== 'missing' && (
          <button type="button" className="action secondary" onClick={() => void cardFiles.openPath(abs).catch(() => {})}>
            <ExternalLink size={12} /> Open in default app
          </button>
        )}
      </div>
    </div>
  )
}

registerCardUI({
  kind: 'audio',
  iconClass: 'media',
  icon: (size = 13) => <FileAudio size={size} className="item-icon media" />,
  HeaderActions: FileHeaderActions,
  Body: AudioCardBody,
})

registerCardUI({
  kind: 'file',
  iconClass: 'doc',
  icon: (size = 13) => <FileIcon size={size} className="item-icon doc" />,
  HeaderActions: FileHeaderActions,
  Body: GenericFileCardBody,
})
