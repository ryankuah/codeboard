// Built-in Document card: WYSIWYG TipTap editor with right-click "Ask about this".
import React from 'react'
import { FileText } from 'lucide-react'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps } from '../card-registry'
import { passageAt } from '../chat'
import { DocEditor } from '../doc-editor'

function DocCardBody({ card, active, onAsk, actions }: CardBodyProps) {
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
      <DocEditor
        html={card.body}
        editable={active}
        label="Document text"
        header={<h1 className="artifact-title">{card.title}</h1>}
        onSave={(html) => actions.saveDocBody(card.id, html)}
      />
    </article>
  )
}

registerCardUI({
  kind: 'doc',
  addMenu: { label: 'Doc', hint: 'Rich text document', order: 40, keywords: 'note document text' },
  iconClass: 'doc',
  icon: (size = 13) => <FileText size={size} className="item-icon doc" />,
  Body: DocCardBody,
})
