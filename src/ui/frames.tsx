// Unified actions and card body dispatcher via the Card UI Registry.
import React from 'react'
import type { Board, Card, CardKind, DrawingShape, MessageRef } from '../core/model'
import { cardKind } from '../core/model'
import { getCardUI } from './card-registry'
import type { AgentControlProps } from './connections'
import type { MenuState } from './dialogs'

export type FrameActions = {
  send(threadId: string, text: string, quote?: string, refs?: MessageRef[]): void
  retry(threadId: string, replyId: string): void
  cancel(threadId: string, replyId: string): void
  respondRequest?(
    threadId: string,
    replyId: string,
    requestId: string,
    response: { decision?: string; answers?: Record<string, string | string[]>; feedback?: string; label?: string },
  ): void
  /** Creates a fork attached in parent's subcard panel and returns its id. */
  fork(threadId: string, messageId: string, quote: string): string | undefined
  /** Reply blocks/text dragged onto empty canvas: creates a standalone Doc/HTML/Chart card (not a fork). */
  dropChatBlock?(content: string, point: { x: number; y: number }): void
  /** Archive cards (off the board, into the sidebar's Archived list). */
  archiveCards(cardIds: string[]): void
  /** Restore an archived card back onto the board. */
  restoreCard(cardId: string): void
  /** Promote a fork card into an editable doc card. */
  convertForkToDoc(forkId: string): void
  /** Add a one-shot reference chip into a thread's chat composer. */
  addComposerRef?(threadId: string, ref: MessageRef): void
  /** Toggle embedded Browser DevTools sidecard on a Browser card. */
  toggleBrowserDevTools(browserCardId: string): void
  /** Delete any card. */
  deleteCard(cardId: string): void
  /** Toggle a card's floating top-right subcard bar (never auto-closes on deselect). */
  toggleSidebar(cardId: string, open?: boolean): void
  /** Select which subcard is open in a parent's attached side panel (undefined hides the panel). */
  selectChild(parentId: string, childId: string | undefined): void
  /** Create a new subcard attached to `parentId`. */
  addChildCard(parentId: string, kind: CardKind, opts?: { title?: string; quote?: string; url?: string; lockedToParent?: boolean }): string | undefined
  /** Attach an existing card as a subcard of `parentId`. */
  attachCard(cardId: string, parentId: string): void
  /** "Make main": swap a subcard with its parent (it takes the parent's place; the parent becomes its subcard). */
  makeMain(cardId: string): void
  /** Promote a non-locked subcard out of its parent onto the board at `at` (its subtree comes with it). */
  promoteCard(cardId: string, at: { x: number; y: number }): void
  /** Pick up / drop a card in the viewport HUD. */
  pickupCard?(cardId: string): void
  /** Open a localhost or web URL in a new browser card on the board. */
  openBrowserUrl?(url: string, nearCardId?: string): void
  /** Save a PNG data URL as a board asset and attach it as an image subcard of `parentId`. */
  addImageCard?(parentId: string, dataUrl: string, title: string): void
  /** Open Settings at a section (e.g. 'devices'). */
  openSettings?(section?: 'providers' | 'secrets' | 'devices'): void
  /** Reopen or start a thread with this card referenced; a prompt (from a widget's askAgent) is sent there. */
  askAboutCard?(cardId: string, prompt?: string): void
  focusFrame(frameId: string, refs?: MessageRef[]): void
  openRef(ref: MessageRef): void
  saveHtmlSource(cardId: string, html: string): Promise<void>
  saveDocBody(cardId: string, body: string): void
  updateLiveContext(cardId: string, context: string): void
  updateCardStatus?(cardId: string, status: { label: string; tone?: 'neutral' | 'ok' | 'warn' | 'error' } | null): void
  updateCardProps(cardId: string, patch: Record<string, unknown>, opts?: { resetWidth?: boolean }): void
  /** Rename a card; a file-backed card's file is renamed with it. */
  renameCard(cardId: string, title: string): void
  /** Point a file card whose file went missing at another file. */
  relinkFile?(cardId: string): void
  /** Marks on an image card (image space; see core/images.ts). */
  addAnnotation?(cardId: string, shape: DrawingShape): void
  updateAnnotation?(cardId: string, id: string, patch: Partial<Omit<DrawingShape, 'id' | 'createdAt'>>): void
  removeAnnotations?(cardId: string, ids: string[]): void
  /** Write a copy of an image with its marks drawn in; asks whether the card should show it or a new card should. */
  flattenImage?(cardId: string): void
  menu(state: MenuState): void
  close(): void
}

/** Renders the registered Body component for any card kind. */
export function CardBodyView({
  board,
  card,
  codebasePath,
  active,
  isCanvasDragging,
  showCode,
  autoFocus,
  initialRefs,
  onConsumedInitialRefs,
  agentControls,
  onCodeSaved,
  onAsk,
  onOpenFork,
  actions,
}: {
  board: Board
  card: Card
  codebasePath?: string
  active: boolean
  isCanvasDragging: boolean
  showCode: boolean
  autoFocus: boolean
  initialRefs?: MessageRef[]
  onConsumedInitialRefs(): void
  agentControls: AgentControlProps
  onCodeSaved(): void
  onAsk(passage: string, point: { x: number; y: number }): void
  onOpenFork(forkId: string): void
  actions: FrameActions
}) {
  const ui = getCardUI(cardKind(card))
  const Body = ui?.Body
  return (
    <div className={`element-card kind-${cardKind(card)}`}>
      <div className="element-pane">
        {Body && (
          <Body
            board={board}
            card={card}
            codebasePath={codebasePath}
            active={active}
            isCanvasDragging={isCanvasDragging}
            showCode={showCode}
            autoFocus={autoFocus}
            initialRefs={initialRefs}
            onConsumedInitialRefs={onConsumedInitialRefs}
            agentControls={agentControls}
            onCodeSaved={onCodeSaved}
            onAsk={onAsk}
            onOpenFork={onOpenFork}
            actions={actions}
          />
        )}
      </div>
    </div>
  )
}
