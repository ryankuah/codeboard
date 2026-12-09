// Built-in HTML Element card: sandboxed live mini-app with window.codeboard API and inline code editor.
import React, { useEffect, useState } from 'react'
import { Code2, Eye, MessageSquarePlus, Save } from 'lucide-react'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps, CardHeaderProps } from '../card-registry'
import { ElementFrame } from '../element-frame'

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

function HtmlCardBody({ board, card, active, isCanvasDragging, showCode, onCodeSaved, actions }: CardBodyProps) {
  const [codeDraft, setCodeDraft] = useState(card.body)
  const [reload, setReload] = useState(0)
  const scrollCls = `nodrag${active ? ' nowheel' : ''}`

  useEffect(() => {
    setCodeDraft(card.body)
  }, [card.body, card.updatedAt])

  return (
    <div className="element-stage" aria-label={card.title}>
      {showCode ? (
        <div className={`code-editor-wrap ${scrollCls}`}>
          <div className="code-editor-bar">
            <span>{card.htmlFile || `.codeboard/elements/${card.id}/index.html`}</span>
            <button
              type="button"
              className="action"
              onClick={() => {
                void actions.saveHtmlSource(card.id, codeDraft).then(() => {
                  setReload((n) => n + 1)
                  onCodeSaved()
                })
              }}
            >
              <Save size={13} /> Save & run
            </button>
          </div>
          <textarea
            className="code-editor"
            aria-label="HTML element source"
            spellCheck={false}
            value={codeDraft}
            onChange={(e) => setCodeDraft(e.target.value)}
          />
        </div>
      ) : (
        <div className={`rf-html-preview${isCanvasDragging ? ' no-pointer' : ''}`}>
          <ElementFrame
            projectId={board.projectId}
            artifact={card}
            interactive={active && !isCanvasDragging}
            reloadToken={reload}
            className="el-iframe-full"
            onContextUpdate={(ctx) => actions.updateLiveContext(card.id, ctx)}
            onStatusUpdate={(st) => actions.updateCardStatus?.(card.id, st)}
            onAskAgent={() => actions.askAboutCard?.(card.id)}
            onRequestExec={actions.requestExec}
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
