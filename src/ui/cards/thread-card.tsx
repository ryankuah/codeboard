// Built-in Thread (Chat) card: full conversation, composer with dragged reference chips,
// forks (open as subcards), and drag-out blocks creating standalone Doc/HTML/Chart cards.
import React, { useMemo } from 'react'
import { FileText, History, MessageSquare } from 'lucide-react'
import type { Message } from '../../core/model'
import { forksOfThread, threadPropsOf } from '../../core/model'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps, CardHeaderProps } from '../card-registry'
import { Chat, Markdown } from '../chat'
import { composerTextOf } from '../../core/drag'
import { dropIntoComposer, selectDropTarget, useDropTarget } from '../drop-targets'
import type { ChatActions } from '../chat'

function ThreadHeaderActions({ card, actions }: CardHeaderProps) {
  const tp = threadPropsOf(card)
  const label = tp.hideWorkHistory ? 'Show work history' : 'Collapse work history'
  return (
    <>
      {tp.messages.length > 0 && (
        <button
          type="button"
          className="iconbtn"
          aria-label={label}
          title={label}
          aria-expanded={!tp.hideWorkHistory}
          onClick={() => actions.updateCardProps(card.id, { hideWorkHistory: !tp.hideWorkHistory })}
        >
          <History size={13} />
        </button>
      )}
      {tp.forkOf && (
        <button
          type="button"
          className="iconbtn"
          aria-label="Edit as document"
          title="Turn into an editable document"
          onClick={() => actions.convertForkToDoc(card.id)}
        >
          <FileText size={13} />
        </button>
      )}
    </>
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
  const directForks = useMemo(() => forksOfThread(board, card.id), [board, card.id])

  // Reply text from another thread goes into the message box (quoted; code stays a block). Files from Finder open as
  // cards beside the thread and are attached to the next message. Board cards dropped here are attached by the stage.
  useDropTarget(card.id, {
    accepts: (p) => {
      if (p.kind === 'content') return p.fromThreadId === card.id ? null : `Add to message in ${card.title}`
      if (p.kind === 'files') return actions.openFilesNear ? `Attach to ${card.title}` : null
      return null
    },
    drop: async (p, point) => {
      if (p.kind === 'content') {
        selectDropTarget(card.id)
        dropIntoComposer(card.id, { text: composerTextOf(p.content) })
      } else if (p.kind === 'files' && p.paths?.length) {
        const refs = (await actions.openFilesNear?.(p.paths, card.id)) ?? []
        selectDropTarget(card.id)
        if (refs.length) dropIntoComposer(card.id, { refs, point })
      }
    },
  })

  const chatActions = useMemo<ChatActions>(
    () => ({
      send: (text, refs, replyId, path) => actions.send(card.id, text, undefined, refs, replyId, path),
      newThread: () => actions.newThreadNear(card.id),
      clear: (done) => actions.clearThread(card.id, done),
      toggleHistory: () => actions.updateCardProps(card.id, { hideWorkHistory: !threadPropsOf(card).hideWorkHistory }),
      saveDraft: (draft) => actions.updateCardProps(card.id, { draft }),
      resumeQueue: () => actions.resumeQueue(card.id),
      removeQueued: (id) => actions.removeQueued(card.id, id),
      retry: (rid) => actions.retry(card.id, rid),
      cancel: (rid) => actions.cancel(card.id, rid),
      respondRequest: (rid, reqId, resp) => actions.respondRequest?.(card.id, rid, reqId, resp),
      onRightClickFork: (m: Message, passage: string) => actions.fork(card.id, m.id, passage),
      dropBlock: (_m, quote, point) => actions.dropChatBlock?.(quote, point),
      openFork: onOpenFork,
      openRef: actions.openRef,
    }),
    [actions, card, onOpenFork],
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
                {tp.forkOf.plainText ? <span className="fork-selection">{tp.forkOf.quote}</span> :
                  <Markdown text={tp.forkOf.quote} boardId={board.projectId} codebasePath={codebasePath} />}
              </blockquote>
            </div>
          ) : undefined
        }
        initialRefs={initialRefs}
        onConsumedInitialRefs={onConsumedInitialRefs}
        autoFocus={autoFocus}
        active={active}
        label={isFork ? `Fork: ${card.title}` : card.title}
        scrollClassName="nodrag nowheel"
      />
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
