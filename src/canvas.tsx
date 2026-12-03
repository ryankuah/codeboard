import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, GitBranch, MessageSquare, Pencil, Plus, Shapes } from 'lucide-react'
import type { Area, Project } from './model'
import { NodePage, NodeText } from './text'
import { CanvasZoom } from './canvas-zoom'
import type { ZoomHandle } from './canvas-zoom'
import { categoryKey, childPath, orderOf, rootsOf, sectionKey, sectionsOf } from './graph'
import type { Section } from './graph'
import type { Editing } from './editor'

function NodeBody({ area, project, assets, areas, onNavigate }: { area: Area; project: string; assets?: Record<string, string>; areas: Area[]; onNavigate: (id: string) => void }) {
  const plan = { project, nodeDir: area.id, areas, assets, onNavigate }
  const notes = area.items?.filter(item => item.kind !== 'open')
  return <>
    {area.summary && <p><NodeText text={area.summary} plan={plan} /></p>}
    {!!notes?.length && <ul className="node-notes">{notes.map((item, i) => <li key={i}>
      <NodeText text={item.text} plan={plan} />
      {item.options?.length ? ' — ' + item.options.join(' / ') : ''}
    </li>)}</ul>}
    {area.page && <NodePage text={area.page} plan={plan} />}
  </>
}

type Props = {
  p: Project
  here?: string
  /** Sections opened on the canvas, by place. Everything starts closed. */
  opened: ReadonlySet<string>
  onToggle: (key: string) => void
  onSelect: (id?: string) => void
  onNavigate: (id: string) => void
  /** Absent while a proposal is on the canvas. */
  onAttach?: (id: string, files: File[]) => void
  /** Absent while nodes cannot be edited by hand. */
  onEdit?: (editing: Editing) => void
  chat: React.ReactNode
  onToggleChat: () => void
  preview?: ReadonlyMap<string, string>
  /** Changes when the selection should be brought into view. */
  reveal: number
  onExitPreview: () => void
}

export function Canvas({ p, here, opened, onToggle, onSelect, onNavigate, onAttach, onEdit, chat, onToggleChat, preview, onExitPreview, reveal }: Props) {
  const viewport = useRef<HTMLDivElement>(null)
  const layout = useRef<HTMLDivElement>(null)
  const zoom = useRef<ZoomHandle>(null)
  const drag = useRef<{ x: number; y: number; lastX: number; lastY: number; moved: boolean }>(undefined)
  const [dropping, setDropping] = useState<string>()
  const byId = useMemo(() => new Map(p.areas.map(a => [a.id, a])), [p.areas])
  const order = useMemo(() => orderOf(p.areas), [p.areas])
  const roots = useMemo(() => rootsOf(p.areas), [p.areas])
  const filled = p.areas.length > 0
  // The canvas has room to scroll past its edges, so it opens centred on the selection or on everything.
  useEffect(() => {
    if (!filled) return
    const selected = here && viewport.current?.querySelector('article[data-node="' + CSS.escape(here) + '"]')
    if (selected) zoom.current?.show(selected)
    else zoom.current?.fit()
  }, [filled])
  useEffect(() => {
    const selected = reveal && here && viewport.current?.querySelector('article[data-node="' + CSS.escape(here) + '"]')
    if (selected) zoom.current?.show(selected)
  }, [reveal])
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select')) return
      if (here) onSelect()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })

  // Opening a section grows the tree around its card. Hold that card where it was clicked.
  const held = useRef<{ path: string; left: number; top: number }>(undefined)
  const at = (path: string) => viewport.current?.querySelector('article[data-path="' + CSS.escape(path) + '"]')?.getBoundingClientRect()
  function toggle(path: string, key: string) {
    const box = at(path)
    held.current = box && { path, left: box.left, top: box.top }
    onToggle(key)
  }
  useLayoutEffect(() => {
    const box = held.current && at(held.current.path)
    if (box) zoom.current?.pan(held.current!.left - box.left, held.current!.top - box.top)
    held.current = undefined
  }, [opened])

  function sectionRow(path: string, card: Area, section: Section) {
    const key = sectionKey(path, section.key)
    const open = opened.has(key)
    const category = section.type && section.type !== card.id ? byId.get(section.type) : undefined
    const categoryOpen = opened.has(categoryKey(path, section.key))
    return <section key={section.key} className={'relation' + (open ? ' open' : '')} aria-label={section.name}
      onClick={e => { e.stopPropagation(); toggle(path, key) }}>
      <div className="relation-head">
        <button className="relation-title" aria-expanded={open} aria-label={(open ? 'Close ' : 'Open ') + section.name + ' on ' + card.name}
          onClick={e => { e.stopPropagation(); toggle(path, key) }}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}<span>{section.name}</span>
          <small>{section.links.length}</small>
        </button>
        {category && <button className={'iconbtn relation-category' + (categoryOpen ? ' on' : '')} aria-pressed={categoryOpen}
          aria-label={'Show the ' + category.name + ' node'} title={'Show the ' + category.name + ' node'}
          onClick={e => { e.stopPropagation(); if (!open) onToggle(key); toggle(path, categoryKey(path, section.key)) }}><Shapes size={12} /></button>}
        {onEdit && <button className="iconbtn relation-add" aria-label={'Add to ' + section.name + ' on ' + card.name} title={'Add a node to ' + section.name}
          onClick={e => { e.stopPropagation(); onEdit({ kind: 'link', from: section.source ?? card.id, relation: section.relation, open: [key] }) }}><Plus size={13} /></button>}
      </div>
      {section.line && <p>{section.line}</p>}
    </section>
  }

  function card(id: string, path: string, note?: string, category = false): React.ReactNode {
    const area = byId.get(id)
    if (!area) return null
    const { own, flipped } = sectionsOf(p.areas, id, order)
    const root = !note && !category && path === id
    const lanes = [...own, ...flipped].filter(s => opened.has(sectionKey(path, s.key)))
    return <li key={path}>
      <article className={'treecard' + (root ? ' root' : '') + (category ? ' category' : '') + (here === id ? ' selected' : '') + (dropping === path ? ' dropping' : '')}
        aria-label={area.name} data-node={id} data-path={path} onClick={() => onSelect(id)}
        onDragOver={e => { if (onAttach && e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDropping(path) } }}
        onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(undefined) }}
        onDrop={e => { e.preventDefault(); setDropping(undefined); onAttach?.(id, [...e.dataTransfer.files]) }}>
        {note && <div className="link-note" title={note}>{note}</div>}
        <div className="cardhead">
          {root && <GitBranch size={14} />}
          {category && <Shapes size={13} />}
          <button className="node-name" aria-pressed={here === id} onClick={e => { e.stopPropagation(); onSelect(id) }}>{area.name}</button>
        </div>
        {preview?.has(id) && <small className="preview-tag">Preview · {preview.get(id)}</small>}
        <div className="card-detail">
          <NodeBody area={area} project={p.id} assets={p.assets} areas={p.areas} onNavigate={onNavigate} />
          {own.map(s => sectionRow(path, area, s))}
          {flipped.length > 0 && <div className="flipped" aria-label={'Nodes using ' + area.name}>
            <div className="flipped-caption">{area.name} on other nodes</div>
            {flipped.map(s => sectionRow(path, area, s))}
          </div>}
          {onEdit && here === id && <div className="card-actions">
            <button aria-label={'Edit ' + area.name} onClick={e => { e.stopPropagation(); onEdit({ kind: 'text', id }) }}><Pencil size={12} />Edit</button>
            <button aria-label={'Add a relationship to ' + area.name} onClick={e => {
              e.stopPropagation()
              onEdit({ kind: 'relation', from: id, open: name => [sectionKey(path, 'r:' + (own.find(s => s.name.toLowerCase() === name.toLowerCase())?.name ?? name))] })
            }}><Plus size={12} />Relationship</button>
          </div>}
        </div>
      </article>
      {lanes.length > 0 && <ul className="branches">{lanes.map(s => {
        const showCategory = s.type && s.type !== id && byId.has(s.type) && opened.has(categoryKey(path, s.key))
        return <li key={s.key} className="lane">
          <div className="lane-label">{s.name}</div>
          <ul className="branches">
            {showCategory && card(s.type!, childPath(path, s.key + ':category', s.type!), undefined, true)}
            {s.links.map(l => card(l.node, childPath(path, s.key, l.node), l.note))}
          </ul>
        </li>
      })}</ul>}
    </li>
  }

  return (
    <section className="tree-canvas" aria-label="Project canvas">
      <div className="tree-heading"><h1>{p.name}</h1><CanvasZoom ref={zoom} viewport={viewport} layout={layout} />
        {onEdit && <button className="new-node" onClick={() => onEdit({ kind: 'new' })}><Plus size={14} />New node</button>}
        <button className="planner-toggle" aria-controls="planner-sidebar" aria-expanded={!!chat} aria-label={chat ? 'Hide planner' : 'Open planner'} onClick={onToggleChat}><MessageSquare size={14} />Planner</button>
        {preview && <button className="exit-preview" onClick={onExitPreview}>Exit preview</button>}</div>
      <div className="tree-workspace">
      <div className="tree-viewport" ref={viewport}
        onPointerDown={e => {
          if (e.button || (e.target as Element).closest('.treecard')) return
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, moved: false }
        }}
        onPointerMove={e => {
          const d = drag.current
          if (!d) return
          if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) d.moved = true
          if (d.moved) zoom.current?.pan(e.clientX - d.lastX, e.clientY - d.lastY)
          d.lastX = e.clientX
          d.lastY = e.clientY
        }}
        onPointerUp={() => { if (drag.current && !drag.current.moved) onSelect(); drag.current = undefined }}
        onPointerCancel={() => { drag.current = undefined }}>
        <div className="plan-room" aria-hidden="true" />
        <div className="plan-layout" ref={layout}>
          {roots.map(root => <ul key={root.id} className="branches tree-root" aria-label={root.name}>{card(root.id, root.id)}</ul>)}
        </div>
      </div>
      {chat}
      </div>
    </section>
  )
}
