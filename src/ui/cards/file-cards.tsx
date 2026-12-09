// File-backed cards: each is a view of a real file (the card stores only its path). Code and text in CodeMirror,
// PDFs in a pdf.js viewer, spreadsheets in Univer, Word documents in SuperDoc, and slides as a preview.
// Formats are picked by extension through the card registry (src/core/cards.ts), one entry per format.
import React, { Suspense, useEffect, useMemo, useState } from 'react'
import { FileCode2, FileSpreadsheet, FileText, FileType2, FolderOpen, Loader2, Presentation } from 'lucide-react'
import { getCardCore } from '../../core/cards'
import { baseName, cardAbsPath, extOf, fileLockOf } from '../../core/files'
import type { Board, Card } from '../../core/model'
import { cardKind } from '../../core/model'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps, CardHeaderProps } from '../card-registry'
import { cardFiles } from '../bridge'
import type { SheetData } from '../bridge'
import { CodeEditor } from '../code-editor'
import { binaryIO, FileDocBanner, textIO, useFileDoc, useFileWatch } from '../file-doc'
import type { FileDocIO } from '../file-doc'

const SheetEditor = React.lazy(() => import('../sheet-editor'))
const DocxEditor = React.lazy(() => import('../docx-editor'))
const PdfViewer = React.lazy(() => import('../pdf-viewer'))

/** The card's file as an absolute path. */
export function useCardPath(card: Card, codebasePath: string | undefined): string | undefined {
  const file = (card.props as { file?: string } | undefined)?.file
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => cardAbsPath(card, codebasePath), [file, codebasePath])
}

/** "Being edited by <thread>": a running agent turn references this binary file, so the card is read-only. */
export function lockedByOf(board: Board, card: Card): string | undefined {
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
function useFlushOnBlur(active: boolean, flush: () => Promise<void>) {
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

const missingDoc = { status: 'missing' as const, error: '', conflict: false, reload: async () => {}, keepMine: async () => {} }

// ─── Slides (.pptx): a preview; agents do the editing ───

type SlidesPreview = { state: 'converting' } | { state: 'pdf'; path: string; version: number } | { state: 'none'; reason: string; outline: string }

function SlidesCardBody({ card, codebasePath, active, isCanvasDragging, actions }: CardBodyProps) {
  const abs = useCardPath(card, codebasePath)
  const w = useFileWatch(abs)
  const [preview, setPreview] = useState<SlidesPreview>({ state: 'converting' })
  useEffect(() => {
    if (!abs || w.status !== 'ready') return
    let alive = true
    setPreview({ state: 'converting' })
    void (async () => {
      const r = await cardFiles.slidesPreview(abs).catch((e) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) }))
      if (!alive) return
      if (r.ok) {
        await cardFiles.watch(r.pdfPath).catch(() => {})
        if (alive) setPreview({ state: 'pdf', path: r.pdfPath, version: w.version })
        return
      }
      const outline = await cardFiles.fileText(abs, 0, 20000).then((t) => t.text, () => '')
      if (alive) setPreview({ state: 'none', reason: r.reason, outline })
    })()
    return () => {
      alive = false
    }
  }, [abs, w.status, w.version])
  return (
    <div className={`file-card slides-card nodrag${active ? ' nowheel' : ''}`}>
      {w.status === 'missing' && <FileDocBanner doc={missingDoc} absPath={abs} onRelink={() => actions.relinkFile?.(card.id)} />}
      {w.status === 'ready' && preview.state === 'converting' && <Loading label="Rendering slides…" />}
      {w.status === 'ready' && preview.state === 'pdf' && (
        <Suspense fallback={<Loading label="Rendering slides…" />}>
          <PdfViewer absPath={preview.path} version={preview.version} interactive={active && !isCanvasDragging} />
        </Suspense>
      )}
      {w.status === 'ready' && preview.state === 'none' && (
        <div className="slides-fallback">
          <p className="file-banner info" role="status">
            <Presentation size={13} />
            <span>
              {preview.reason === 'needs-libreoffice'
                ? 'Preview needs LibreOffice. Install it (brew install --cask libreoffice) to see the slides here.'
                : "Couldn't render a preview of these slides."}{' '}
              Agents can still read and edit the deck.
            </span>
          </p>
          {preview.outline && <pre className="slides-outline">{preview.outline}</pre>}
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
  return (
    <div className={`file-card sheet-card nodrag${active ? ' nowheel' : ''}${interactive ? '' : ' passive'}`}>
      <FileDocBanner doc={doc} absPath={abs} lockedBy={lockedBy} onRelink={() => actions.relinkFile?.(card.id)} />
      {doc.status === 'loading' && <Loading />}
      {doc.status === 'ready' && doc.content && (
        <Suspense fallback={<Loading label="Loading spreadsheet…" />}>
          <SheetEditor data={doc.content} version={doc.version} editable={active && !lockedBy} onChange={doc.change} />
        </Suspense>
      )}
    </div>
  )
}

// ─── Word documents (.docx) ───

function DocxCardBody({ board, card, codebasePath, active, isCanvasDragging, actions }: CardBodyProps) {
  const abs = useCardPath(card, codebasePath)
  const lockedBy = lockedByOf(board, card)
  // Exporting DOCX is heavier than serializing text: wait a little longer after typing stops.
  const doc = useFileDoc(abs, binaryIO, { locked: Boolean(lockedBy), saveAfterMs: 1200 })
  useFlushOnBlur(active, doc.flush)
  const interactive = active && !isCanvasDragging
  return (
    <div className={`file-card docx-card nodrag${active ? ' nowheel' : ''}${interactive ? '' : ' passive'}`}>
      <FileDocBanner doc={doc} absPath={abs} lockedBy={lockedBy} onRelink={() => actions.relinkFile?.(card.id)} />
      {doc.status === 'loading' && <Loading />}
      {doc.status === 'ready' && doc.content !== undefined && (
        <Suspense fallback={<Loading label="Loading document…" />}>
          <DocxEditor base64={doc.content} version={doc.version} name={baseName(abs ?? 'document.docx')} editable={active && !lockedBy} onChange={doc.change} />
        </Suspense>
      )}
    </div>
  )
}

registerCardUI({
  kind: 'code',
  iconClass: 'code',
  icon: (size = 13) => <FileCode2 size={size} className="item-icon code" />,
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
