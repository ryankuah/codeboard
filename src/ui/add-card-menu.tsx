// Right-click menu on empty board space: "Open file…", then "New" (card types that create a file, e.g. Doc and
// Sheet) and every other card type that opts in through `addMenu` in the card registry.
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { FolderOpen } from 'lucide-react'
import type { CardKind } from '../core/model'
import { listAddableCardUIs } from './card-registry'

export type AddCardMenuState = { clientX: number; clientY: number; at: { x: number; y: number } }

type Item = {
  key: string
  label: string
  hint?: string
  icon: React.ReactNode
  keywords: string
  section: 'open' | 'new' | 'add'
  run(): void
}

const SECTION_LABEL: Record<Item['section'], string | undefined> = { open: undefined, new: 'New', add: 'Add' }

export function AddCardMenu({
  state,
  onPick,
  onOpenFile,
  onClose,
}: {
  state: AddCardMenuState
  onPick(kind: CardKind, at: { x: number; y: number }): void
  onOpenFile(at: { x: number; y: number }): void
  onClose(): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)

  const all = useMemo<Item[]>(() => {
    const open: Item = {
      key: 'open-file',
      label: 'Open file…',
      hint: 'Markdown, code, PDF, spreadsheets, Word, slides',
      icon: <FolderOpen size={14} className="item-icon" />,
      keywords: 'open browse finder import existing pdf xlsx csv md code word slides pptx',
      section: 'open',
      run: () => onOpenFile(state.at),
    }
    const kinds = listAddableCardUIs().map<Item>((s) => ({
      key: s.kind,
      label: s.addMenu.label,
      hint: s.addMenu.hint,
      icon: s.icon(14),
      keywords: `${s.kind} ${s.addMenu.keywords ?? ''}`,
      section: s.addMenu.section === 'new' ? 'new' : 'add',
      run: () => onPick(s.kind, state.at),
    }))
    return [open, ...kinds.filter((k) => k.section === 'new'), ...kinds.filter((k) => k.section === 'add')]
  }, [onOpenFile, onPick, state.at])

  const items = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return all
    return all.filter((s) => `${s.label} ${s.keywords}`.toLowerCase().includes(q))
  }, [all, query])

  useEffect(() => setIndex(0), [query])

  useEffect(() => {
    inputRef.current?.focus()
    const down = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose()
    }
    window.addEventListener('mousedown', down, true)
    return () => window.removeEventListener('mousedown', down, true)
  }, [onClose])

  const pick = (it: Item) => {
    onClose()
    it.run()
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation()
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (items.length) setIndex((i) => (i + 1) % items.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (items.length) setIndex((i) => (i - 1 + items.length) % items.length)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const it = items[index]
      if (it) pick(it)
    }
  }

  const headers = new Set(all.map((i) => i.section).filter((s) => SECTION_LABEL[s])).size
  const height = 52 + Math.max(1, all.length) * 40 + headers * 26
  const left = Math.max(8, Math.min(state.clientX, window.innerWidth - 268))
  const top = Math.max(8, Math.min(state.clientY, window.innerHeight - height - 8))

  return (
    <div
      ref={ref}
      className="menu add-card-menu"
      role="menu"
      aria-label="Add card"
      style={{ left, top }}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      <input
        ref={inputRef}
        className="add-card-filter"
        aria-label="Filter card types"
        placeholder="Add card…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {items.map((it, i) => {
        const label = SECTION_LABEL[it.section]
        const header = label && items[i - 1]?.section !== it.section
        return (
          <React.Fragment key={it.key}>
            {header && (
              <div className="add-card-section" role="presentation">
                {label}
              </div>
            )}
            <button
              type="button"
              role="menuitem"
              className={i === index ? 'on' : ''}
              onMouseEnter={() => setIndex(i)}
              onClick={() => pick(it)}
            >
              <span className="add-card-icon">{it.icon}</span>
              <span className="add-card-text">
                <span className="add-card-label">{it.label}</span>
                {it.hint && <span className="add-card-hint">{it.hint}</span>}
              </span>
            </button>
          </React.Fragment>
        )
      })}
      {!items.length && <p className="add-card-empty">No card types match</p>}
    </div>
  )
}
