// Right-click menu on empty board space: "Open file…", then "New" (card types that create a file, e.g. Doc and
// Sheet) and every other card type that opts in through `addMenu` in the card registry.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { FolderOpen, Search } from 'lucide-react'
import type { CardKind } from '../core/model'
import { listAddableCardUIs } from './card-registry'

export type AddCardMenuState = { clientX: number; clientY: number; at: { x: number; y: number } }

type Item = {
  key: string
  label: string
  hint?: string
  shortcut?: string
  icon: React.ReactNode
  keywords: string
  section: 'primary' | 'more'
  run(): void
}

const SECTION_LABEL: Record<Item['section'], string | undefined> = { primary: undefined, more: 'More' }
const PRIMARY_ORDER = ['thread', 'doc', 'open-file']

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
      hint: 'Markdown, code, PDF, sheets',
      shortcut: '⌘O',
      icon: <FolderOpen size={14} className="item-icon" />,
      keywords: 'open browse finder import existing pdf xlsx csv md code word slides pptx',
      section: 'primary',
      run: () => onOpenFile(state.at),
    }
    const kinds = listAddableCardUIs().map<Item>((s) => ({
      key: s.kind,
      label: s.addMenu.label,
      hint: s.addMenu.hint,
      icon: s.icon(14),
      keywords: `${s.kind} ${s.addMenu.keywords ?? ''}`,
      section: PRIMARY_ORDER.includes(s.kind) ? 'primary' : 'more',
      run: () => onPick(s.kind, state.at),
    }))
    const primary = [...kinds.filter((k) => k.section === 'primary'), open].sort(
      (a, b) => PRIMARY_ORDER.indexOf(a.key) - PRIMARY_ORDER.indexOf(b.key),
    )
    const more = kinds.filter((k) => k.section === 'more')
    return [...primary, ...more]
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

  const [pos, setPos] = useState<{ left: number; top: number }>(() => ({
    left: Math.max(12, Math.min(state.clientX + 6, window.innerWidth - 312)),
    top: Math.max(12, Math.min(state.clientY + 6, window.innerHeight - 440)),
  }))

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const pad = 16
    const bottomPad = 76
    const nextLeft = Math.max(pad, Math.min(state.clientX + 6, window.innerWidth - rect.width - pad))
    const fitsBelow = state.clientY + 6 + rect.height <= window.innerHeight - bottomPad
    const nextTop = fitsBelow
      ? Math.max(pad, state.clientY + 6)
      : Math.max(pad, window.innerHeight - rect.height - bottomPad)
    setPos((old) => (old.left === nextLeft && old.top === nextTop ? old : { left: nextLeft, top: nextTop }))
  }, [state.clientX, state.clientY, items.length])

  return (
    <div
      ref={ref}
      className="menu add-card-menu"
      role="menu"
      aria-label="Add card"
      style={{ left: pos.left, top: pos.top }}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="add-card-filter-wrap">
        <Search size={13} className="add-card-filter-icon" aria-hidden="true" />
        <input
          ref={inputRef}
          className="add-card-filter"
          aria-label="Filter card types"
          placeholder="Add card…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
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
              {it.shortcut && <kbd className="add-card-badge">{it.shortcut}</kbd>}
            </button>
          </React.Fragment>
        )
      })}
      {!items.length && <p className="add-card-empty">No card types match</p>}
    </div>
  )
}
