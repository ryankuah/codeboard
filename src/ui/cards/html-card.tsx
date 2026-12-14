// Built-in HTML Element card: sandboxed live mini-app with window.codeboard API and inline code editor. Its source is
// .codeboard/elements/<id>/index.html (the real copy; board.json keeps none of it).
import React, { useEffect, useRef, useState } from 'react'
import { Code2, Eye, MessageSquarePlus, Save } from 'lucide-react'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps, CardHeaderProps } from '../card-registry'
import { boardStore } from '../bridge'
import { CodeEditor } from '../code-editor'
import { ElementFrame } from '../element-frame'
import { FileDocBanner, textIO, useFileDoc } from '../file-doc'

function HtmlHeaderActions({ card, showCode, onToggleCode, actions }: CardHeaderProps) {
  return (
    <>
      <button
        type="button"
        className="iconbtn"
        aria-label={`Ask agent about ${card.title}`}
        title="Ask an agent about this panel"
        onClick={() => actions.askAboutCard?.(card.id)}
      >
        <MessageSquarePlus size={13} />
      </button>
      <button
        type="button"
        className="rf-pill-btn"
        aria-label={showCode ? 'Show live preview' : 'Show HTML code'}
        title={showCode ? 'Back to the live element' : 'Edit the HTML'}
        onClick={() => onToggleCode(card.id, !showCode)}
      >
        {showCode ? <Eye size={11} /> : <Code2 size={11} />}
        <span>{showCode ? 'Live' : 'Code'}</span>
      </button>
    </>
  )
}

/** Absolute path of the element's index.html (the real copy of its source). */
function useElementPath(projectId: string, cardId: string): string | undefined {
  const [abs, setAbs] = useState<string | undefined>(undefined)
  useEffect(() => {
    setAbs(undefined)
    if (!boardStore.available()) return
    let alive = true
    void boardStore
      .elementAbsPath(projectId, cardId)
      .then((p) => alive && setAbs(p))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [projectId, cardId])
  return abs
}

function HtmlCardBody({ board, card, active, isCanvasDragging, showCode, onCodeSaved, actions }: CardBodyProps) {
  const abs = useElementPath(board.projectId, card.id)
  const doc = useFileDoc(abs, textIO)
  const [reload, setReload] = useState(0)
  const insert = useRef<((text: string) => void) | null>(null)
  const prevShowCode = useRef(showCode)
  const docRef = useRef(doc)
  docRef.current = doc
  // The widget reruns when its file changes on disk (an agent edited it), but not on load.
  const reloadToken = reload + Math.max(0, doc.version - 1)

  useEffect(() => {
    const wasShowingCode = prevShowCode.current
    prevShowCode.current = showCode
    if (!wasShowingCode || showCode || !docRef.current.dirty) return
    let alive = true
    void docRef.current.flush().then(() => {
      if (alive) setReload((n) => n + 1)
    })
    return () => {
      alive = false
    }
  }, [showCode])

  return (
    <div className="element-stage" aria-label={card.title}>
      {showCode ? (
        <div className="code-editor-wrap nodrag nowheel">
          <div className="code-editor-bar">
            <span title={abs}>{card.htmlFile || `.codeboard/elements/${card.id}/index.html`}</span>
            <select
              aria-label="Insert card"
              value=""
              disabled={doc.status !== 'ready'}
              onChange={(event) => {
                const option = event.target.value
                if (!option) return
                const attrs = option.startsWith('existing:')
                  ? `card-id="${option.slice(9).replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"`
                  : `kind="${option}" key="${option}-${crypto.randomUUID().slice(0, 8)}"`
                insert.current?.(`<codeboard-card ${attrs}></codeboard-card>`)
              }}
            >
              <option value="">Insert card…</option>
              <option value="doc">New document</option>
              <option value="thread">New thread</option>
              <optgroup label="Existing card">
                {board.cards.filter((c) => !c.archived && c.kind !== 'html' && !c.lockedToParent && c.id !== card.parentId).map((c) => (
                  <option key={c.id} value={`existing:${c.id}`}>{c.title}</option>
                ))}
              </optgroup>
            </select>
            <button
              type="button"
              className="action"
              onClick={() => {
                void doc.flush().then(() => {
                  setReload((n) => n + 1)
                  onCodeSaved()
                })
              }}
            >
              <Save size={13} /> Save & run
            </button>
          </div>
          <FileDocBanner doc={doc} absPath={abs} />
          {doc.status === 'ready' && doc.content !== undefined && (
            <CodeEditor insertRef={insert} value={doc.content} version={doc.version} ext="html" editable={active} label="HTML element source" onChange={doc.change} />
          )}
        </div>
      ) : (
        <div className={`rf-html-preview${isCanvasDragging ? ' no-pointer' : ''}`}>
          <ElementFrame
            projectId={board.projectId}
            artifact={card}
            interactive={active && !isCanvasDragging}
            reloadToken={reloadToken}
            className="el-iframe-full"
            onContextUpdate={(ctx) => actions.updateLiveContext(card.id, ctx)}
            onStatusUpdate={(st) => actions.updateCardStatus?.(card.id, st)}
            onAskAgent={(prompt) => actions.askAboutCard?.(card.id, prompt)}
          />
        </div>
      )}
    </div>
  )
}

registerCardUI({
  kind: 'html',
  addMenu: { label: 'HTML', hint: 'Live HTML widget', order: 50, keywords: 'widget element chart' },
  iconClass: 'html',
  icon: (size = 13) => <Code2 size={size} className="item-icon html" />,
  HeaderActions: HtmlHeaderActions,
  Body: HtmlCardBody,
})
