// Built-in Thread (Chat) card: full conversation, composer with dragged reference chips,
// fork prompt (attaches fork as subcard), and drag-out blocks creating standalone Doc/HTML/Chart cards.
import React, { useCallback, useMemo, useState } from 'react'
import { FileText, MessageSquare } from 'lucide-react'
import type { Message } from '../../core/model'
import { forksOfThread, threadPropsOf } from '../../core/model'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps, CardHeaderProps } from '../card-registry'
import { Chat, ForkPrompt, Markdown } from '../chat'
import { composerTextOf } from '../../core/drag'
import { dropIntoComposer, selectDropTarget, useDropTarget } from '../drop-targets'
import type { ChatActions, ForkPromptState } from '../chat'

function ThreadHeaderActions({ card, actions }: CardHeaderProps) {
  const tp = threadPropsOf(card)
  if (!tp.forkOf) return null
  return (
    <button
      type="button"
      className="iconbtn"
      aria-label="Edit as document"
      title="Turn into an editable document"
      onClick={() => actions.convertForkToDoc(card.id)}
    >
      <FileText size={13} />
    </button>
  )
}

function ThreadCardBody({
  board,
  card,
  codebasePath,
  active,
  autoFocus,
  initialRefs,
  onConsumedInitialRefs,
  agentControls,
  onOpenFork,
  actions,
}: CardBodyProps) {
  const tp = threadPropsOf(card)
  const isFork = Boolean(tp.forkOf)
  const [prompt, setPrompt] = useState<ForkPromptState | null>(null)
  const closePrompt = useCallback(() => setPrompt(null), [])

  const directForks = useMemo(() => forksOfThread(board, card.id), [board, card.id])

  // Reply text from another thread goes into the message box (quoted; code stays a block). Files from Finder open as
  // cards beside the thread and are attached to the next message. Board cards dropped here are attached by the stage.
  useDropTarget(card.id, {
    accepts: (p) => {
      if (p.kind === 'content') return p.fromThreadId === card.id ? null : `Add to message in ${card.title}`
      if (p.kind === 'files') return actions.openFilesNear ? `Attach to ${card.title}` : null
      return null
    },
    drop: async (p) => {
      if (p.kind === 'content') {
        selectDropTarget(card.id)
        dropIntoComposer(card.id, { text: composerTextOf(p.content) })
      } else if (p.kind === 'files' && p.paths?.length) {
        const refs = (await actions.openFilesNear?.(p.paths, card.id)) ?? []
        selectDropTarget(card.id)
        if (refs.length) dropIntoComposer(card.id, { refs })
      }
    },
  })

  const submitPrompt = (text: string) => {
    if (!prompt) return
    const forkId = actions.fork(prompt.threadId, prompt.messageId, prompt.quote)
    setPrompt(null)
    if (forkId) actions.send(forkId, text)
  }

  const chatActions = useMemo<ChatActions>(
    () => ({
      send: (text, refs) => actions.send(card.id, text, undefined, refs),
      retry: (rid) => actions.retry(card.id, rid),
      cancel: (rid) => actions.cancel(card.id, rid),
      respondRequest: (rid, reqId, resp) => actions.respondRequest?.(card.id, rid, reqId, resp),
      onRightClickFork: (m: Message, passage: string, point) =>
        setPrompt({ threadId: card.id, messageId: m.id, quote: passage, x: point.x, y: point.y }),
      dropBlock: (_m, quote, point) => actions.dropChatBlock?.(quote, point),
      openFork: onOpenFork,
      openRef: actions.openRef,
    }),
    [actions, card.id, onOpenFork],
  )

  return (
    <div className="rf-card-chat">
      <Chat
        thread={card}
        board={board}
        boardId={board.projectId}
        codebasePath={codebasePath}
        forks={directForks}
        actions={chatActions}
        agentControls={agentControls}
        head={
          isFork && tp.forkOf?.quote ? (
            <div className="rf-fork-quote">
              <blockquote>
                <Markdown text={tp.forkOf.quote} boardId={board.projectId} codebasePath={codebasePath} />
              </blockquote>
            </div>
          ) : undefined
        }
        initialRefs={initialRefs}
        onConsumedInitialRefs={onConsumedInitialRefs}
        onEscapeEmpty={card.parentId ? () => actions.deleteCard(card.id) : undefined}
        autoFocus={autoFocus}
        composer={active}
        label={isFork ? `Fork: ${card.title}` : card.title}
        scrollClassName={`nodrag${active ? ' nowheel' : ''}`}
      />
      {prompt && <ForkPrompt x={prompt.x} y={prompt.y} quote={prompt.quote} onSubmit={submitPrompt} onClose={closePrompt} />}
    </div>
  )
}

registerCardUI({
  kind: 'thread',
  addMenu: { label: 'Thread', hint: 'Chat with an agent', order: 0, keywords: 'chat agent ai' },
  iconClass: 'thread',
  icon: (size = 13) => <MessageSquare size={size} className="item-icon thread" />,
  HeaderActions: ThreadHeaderActions,
  Body: ThreadCardBody,
})
