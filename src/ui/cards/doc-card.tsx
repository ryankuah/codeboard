// Built-in Document card: WYSIWYG TipTap editor with right-click "Ask about this". A doc is a view of a Markdown
// (.md) or plain-text (.txt) file; docs in projects without a folder still keep their text in board.json.
import React, { useEffect } from 'react'
import { FileText } from 'lucide-react'
import { cardFileOf, docFileFormat, FILES_DIR } from '../../core/files'
import { docImageTarget } from '../../core/images'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps } from '../card-registry'
import { passageAt } from '../chat'
import { DocEditor } from '../doc-editor'
import { FileDocBanner, textIO, useFileDoc } from '../file-doc'
import { resolveAssetUrl } from '../rich'
import { FileHeaderActions, useCardPath } from './file-cards'

/**
 * Where an image link in a doc loads from. Links are relative to the doc's file; a doc whose text is still in board.json
 * (e.g. a section just dragged out of a thread, on its way to `.codeboard/files/`) resolves them against that folder.
 * Remote and data URLs load as they are; a link that can't be resolved gets no URL rather than a request against the
 * app's own address.
 */
function docImageUrl(projectId: string, codebasePath: string | undefined, docAbs: string | undefined, src: string): string {
  const base = docAbs ?? (codebasePath ? `${codebasePath.replace(/[\\/]+$/, '')}/${FILES_DIR}/new.md` : undefined)
  const target = docImageTarget(codebasePath, base, src)
  if (target) return resolveAssetUrl(projectId, target)
  return /^(https?:|data:|blob:|board-asset:)/i.test(src.trim()) ? src : ''
}

function DocShell({ card, active, onAsk, children }: Pick<CardBodyProps, 'card' | 'active' | 'onAsk'> & { children: React.ReactNode }) {
  const scrollCls = `nodrag${active ? ' nowheel' : ''}`
  return (
    <article
      className={`rf-doc-preview${active ? ' editable' : ''} ${scrollCls}`}
      aria-label={card.title}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onAsk(passageAt(e.currentTarget.querySelector('.doc-editor-body') ?? e.currentTarget, e.target), { x: e.clientX, y: e.clientY })
      }}
    >
      {children}
    </article>
  )
}

function FileDocBody(props: CardBodyProps) {
  const { board, card, codebasePath, active, actions } = props
  const abs = useCardPath(card, codebasePath)
  const doc = useFileDoc(abs, textIO)
  useEffect(() => {
    if (!active) void doc.flush()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])
  return (
    <DocShell {...props}>
      <FileDocBanner doc={doc} absPath={abs} onRelink={() => actions.relinkFile?.(card.id)} />
      {/* The file is the document: no title heading is added above it (the card header shows the title). */}
      {doc.status === 'ready' && doc.content !== undefined && (
        <DocEditor
          value={doc.content}
          format={docFileFormat(abs ?? '')}
          version={doc.version}
          editable={active}
          label="Document text"
          onChange={doc.change}
          imageSrc={(src) => docImageUrl(board.projectId, codebasePath, abs, src)}
        />
      )}
    </DocShell>
  )
}

function DocCardBody(props: CardBodyProps) {
  const { board, card, codebasePath, active, actions } = props
  // A file-backed doc shows its file. A body set on it is content on its way to that file (see file-sync); the card
  // reloads when it lands.
  if (cardFileOf(card)) return <FileDocBody {...props} />
  return (
    <DocShell {...props}>
      <DocEditor
        html={card.body}
        editable={active}
        label="Document text"
        header={<h1 className="artifact-title">{card.title}</h1>}
        onSave={(html) => actions.saveDocBody(card.id, html)}
        imageSrc={(src) => docImageUrl(board.projectId, codebasePath, undefined, src)}
      />
    </DocShell>
  )
}

registerCardUI({
  kind: 'doc',
  addMenu: { label: 'Doc', hint: 'Markdown document', order: 40, keywords: 'note document text markdown', section: 'new' },
  iconClass: 'doc',
  icon: (size = 13) => <FileText size={size} className="item-icon doc" />,
  HeaderActions: FileHeaderActions,
  Body: DocCardBody,
})
