// UI registry for all board card types (thread, doc, html, image, video, browser, terminal, and future plugins).
import React from 'react'
import { FileText } from 'lucide-react'
import type { Board, Card, CardKind, MessageRef } from '../core/model'
import type { AgentControlProps } from './connections'
import type { FrameActions } from './frames'

export type CardHeaderProps = {
  board: Board
  card: Card
  codebasePath?: string
  active: boolean
  showCode: boolean
  onToggleCode(id: string, show: boolean): void
  actions: FrameActions
}

export type CardBodyProps = {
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
}

export type CardUISpec = {
  kind: CardKind
  icon(size?: number): React.ReactNode
  /** CSS class suffix for `.item-icon.<iconClass>`. */
  iconClass?: string
  /** Optional custom left header controls shown when the card is clicked into (`active`). */
  HeaderLeft?: React.ComponentType<CardHeaderProps>
  /** Optional extra header controls shown when the card is clicked into (`active`), beside universal actions. */
  HeaderActions?: React.ComponentType<CardHeaderProps>
  /** Main body rendered inside the unified card shell. */
  Body: React.ComponentType<CardBodyProps>
  /**
   * Show this card type in the board's right-click "add card" menu. Omit for cards that can't be created directly.
   * `section: 'new'` lists it under "New" (kinds that create a file, e.g. Doc and Sheet).
   */
  addMenu?: { label: string; hint?: string; order?: number; keywords?: string; section?: 'new' | 'add' }
}

const uiRegistry = new Map<string, CardUISpec>()

export function registerCardUI(spec: CardUISpec): void {
  uiRegistry.set(spec.kind, spec)
}

export function getCardUI(kind: string | undefined): CardUISpec | undefined {
  return (kind ? uiRegistry.get(kind) : undefined) ?? uiRegistry.get('doc')
}

export function listCardUIs(): CardUISpec[] {
  return [...uiRegistry.values()]
}

/** Card types offered in the board's right-click add menu, in display order. */
export function listAddableCardUIs(): Array<CardUISpec & { addMenu: NonNullable<CardUISpec['addMenu']> }> {
  return listCardUIs()
    .filter((s): s is CardUISpec & { addMenu: NonNullable<CardUISpec['addMenu']> } => Boolean(s.addMenu))
    .sort((a, b) => (a.addMenu.order ?? 100) - (b.addMenu.order ?? 100))
}

export function renderCardIcon(kind: string | undefined, size = 13): React.ReactNode {
  const spec = getCardUI(kind)
  return spec ? spec.icon(size) : <FileText size={size} className="item-icon doc" />
}
