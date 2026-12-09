// Right-click menu on empty board space: lists every card type that opts in through `addMenu` in the card registry.
import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { CardKind } from '../core/model'
import { listAddableCardUIs } from './card-registry'

export type AddCardMenuState = { clientX: number; clientY: number; at: { x: number; y: number } }

export function AddCardMenu({
  state,
  onPick,
  onClose,
}: {
  state: AddCardMenuState
  onPick(kind: CardKind, at: { x: number; y: number }): void
  onClose(): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)

  const all = useMemo(() => listAddableCardUIs(), [])
  const items = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return all
    return all.filter((s) => `${s.addMenu.label} ${s.kind} ${s.addMenu.keywords ?? ''}`.toLowerCase().includes(q))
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

  const pick = (kind: CardKind) => {
    onClose()
    onPick(kind, state.at)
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
      if (it) pick(it.kind)
    }
  }

  const height = 52 + Math.max(1, all.length) * 40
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
      {items.map((s, i) => (
        <button
          key={s.kind}
          type="button"
          role="menuitem"
          className={i === index ? 'on' : ''}
          onMouseEnter={() => setIndex(i)}
          onClick={() => pick(s.kind)}
        >
          <span className="add-card-icon">{s.icon(14)}</span>
          <span className="add-card-text">
            <span className="add-card-label">{s.addMenu.label}</span>
            {s.addMenu.hint && <span className="add-card-hint">{s.addMenu.hint}</span>}
          </span>
        </button>
      ))}
      {!items.length && <p className="add-card-empty">No card types match</p>}
    </div>
  )
}
