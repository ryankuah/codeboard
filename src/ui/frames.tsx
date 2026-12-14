// Unified actions and card body dispatcher via the Card UI Registry.
import type { CardKind, DrawingShape, MessageRef } from '../core/model'
import { ForkSelectionProvider, type ForkSelection } from './card-selection'
import { cardKind } from '../core/model'
import { getCardUI } from './card-registry'
import type { CardBodyProps } from './card-registry'

export type FrameActions = {
  send(threadId: string, text: string, quote?: string, refs?: MessageRef[], steerReplyId?: string, skillPath?: string): Promise<boolean>
  resumeQueue(threadId: string): void
  removeQueued(threadId: string, id: string): void
  retry(threadId: string, replyId: string): void
  cancel(threadId: string, replyId: string): void
  respondRequest?(
    threadId: string,
    replyId: string,
    requestId: string,
    response: { decision?: string; answers?: Record<string, string | string[]>; feedback?: string; label?: string },
  ): void
  /** Creates a fork attached in parent's subcard panel and returns its id. */
  fork(cardId: string, messageId: string | undefined, quote: string, plainText?: boolean): string | undefined
  /** Reply blocks/text dragged onto empty canvas: creates a standalone Doc/HTML/Chart card (not a fork). */
  dropChatBlock?(content: string, point: { x: number; y: number }): void
  /** Archive cards (off the board, into the sidebar's Archived list). */
  archiveCards(cardIds: string[]): void
  /** Promote a fork card into an editable doc card. */
  convertForkToDoc(forkId: string): void
  /** Toggle embedded Browser DevTools sidecard on a Browser card. */
  toggleBrowserDevTools(browserCardId: string): void
  /** Delete any card. */
  deleteCard(cardId: string): void
  /** Open or close a card's side panel of subcards (reopens on the tab that was open last). */
  toggleSidebar(cardId: string, open?: boolean): void
  /** Select which subcard is open in a parent's attached side panel (undefined hides the panel). */
  selectChild(parentId: string, childId: string | undefined): void
  /** Create a new subcard attached to `parentId`. */
  ensureWidgetChildren(hostId: string, children: import('../core/board').WidgetChild[]): void
  newThreadNear(id: string): void
  clearThread(id: string, cleared: () => void): void
  addChildCard(parentId: string, kind: CardKind, opts?: { title?: string; url?: string; lockedToParent?: boolean }): string | undefined
  /** Attach an existing card as a subcard of `parentId`. */
  attachCard(cardId: string, parentId: string): void
  /** Put a card among a parent's side-panel tabs at `index` (reorders a tab already there). */
  moveTab?(cardId: string, parentId: string, index: number): void
  /** Promote a non-locked subcard out of its parent onto the board at `at` (its subtree comes with it). */
  promoteCard(cardId: string, at: { x: number; y: number }): void
  /** Open files (by path) as cards beside `nearCardId` (one already on the board is reused); returns refs to them. */
  openFilesNear?(paths: string[], nearCardId: string): Promise<MessageRef[]>
  /** Open a localhost or web URL in a new browser card on the board. */
  openBrowserUrl?(url: string, nearCardId?: string): void
  /** Save a PNG data URL as a board asset and attach it as an image subcard of `parentId`. */
  addImageCard?(parentId: string, dataUrl: string, title: string): void
  /** Open Settings at a section (e.g. 'devices'). */
  openSettings?(section?: 'providers' | 'secrets' | 'devices'): void
  /** Reopen or start a thread with this card referenced; a prompt (from a widget's askAgent) is sent there. */
  askAboutCard?(cardId: string, prompt?: string): void
  openRef(ref: MessageRef): void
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
  /**
   * Move an image card into a document: `place` gets the picture (project-relative file, marks flattened into a copy
   * first) and puts it in; when it did, the card leaves the board (its file stays).
   */
  takeImageCard?(cardId: string, place: (img: { file?: string; url?: string; alt: string }) => Promise<boolean>): Promise<void>
}

/** Renders the registered Body component for any card kind. */
export function CardBodyView({ onForkSelection, ...props }: CardBodyProps & { onForkSelection: ForkSelection }) {
  const kind = cardKind(props.card)
  const Body = getCardUI(kind)?.Body
  return (
    <div className={`element-card kind-${kind}`}>
      <ForkSelectionProvider value={onForkSelection}>
        <div className="element-pane">{Body && <Body {...props} />}</div>
      </ForkSelectionProvider>
    </div>
  )
}
