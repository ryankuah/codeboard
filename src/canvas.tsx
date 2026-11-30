import React, { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { ChevronDown, ChevronRight, Link2, ListFilter, MessageSquare, X } from 'lucide-react'
import type { Area, PlanTree, Project } from './model'
import { NodeText } from './text'
import type { PlanContext } from './text'
import { CanvasZoom } from './canvas-zoom'
import type { ZoomHandle } from './canvas-zoom'
import { LinkLines } from './link-lines'
import { cardOf as cardIn, linksOf, ruleView, shownAt } from './links'
import { ancestorsOf, branchesOf } from './trees'
import { systemsOf } from './systems'
import type { SystemUse } from './systems'

function NodeBody({ area, plan, lead }: { area: Area; plan: PlanContext; lead?: string }) {
  const notes = area.items?.filter(item => item.kind !== 'open')
  return <>
    {(lead || area.summary) && <p>{lead && <b>{lead}. </b>}<NodeText text={area.summary} plan={plan} /></p>}
    {!!notes?.length && <ul className="node-notes">{notes.map((item, i) => <li key={i}>
      <NodeText text={item.text} plan={plan} />
      {item.options?.length ? ' — ' + item.options.join(' / ') : ''}
    </li>)}</ul>}
    {area.page && <div className="node-page">{area.page}</div>}
  </>
}

type Props = {
  p: Project
  trees: PlanTree[]
  here?: string
  onSelect: (id?: string) => void
  onNavigate: (id: string) => void
  onFilter: (filters: string[], target?: string) => void
  onFold: (id: string) => void
  chat: React.ReactNode
  onToggleChat: () => void
  preview?: ReadonlyMap<string, string>
  /** Changes when the selection should be brought into view. */
  reveal: number
  onExitPreview: () => void
}

type Branch = {
  id: string
  name: string
  area?: Area
  definitions: Area[]
  uses: SystemUse[]
  open: boolean
  foldable: boolean
  children: Branch[]
}

export function Canvas({ p, trees, here, onSelect, onNavigate, onFilter, onFold, chat, onToggleChat, preview, onExitPreview, reveal }: Props) {
  const systems = useMemo(() => systemsOf(p.areas), [p.areas])
  const viewport = useRef<HTMLDivElement>(null)
  const layout = useRef<HTMLDivElement>(null)
  const zoom = useRef<ZoomHandle>(null)
  const drag = useRef<{ x: number; y: number; left: number; top: number; moved: boolean }>(undefined)
  const filled = p.areas.length > 0
  useEffect(() => {
    if (filled && !here) viewport.current?.querySelector('[data-node="' + CSS.escape(p.activeTree ?? trees[0].id) + '"]')?.scrollIntoView({ block: 'center', inline: 'start' })
  }, [filled])
  useEffect(() => {
    if (reveal && here) viewport.current?.querySelector('[data-node="' + CSS.escape(here) + '"]')?.scrollIntoView({ block: 'center', inline: 'center' })
  }, [reveal])
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select')) return
      if (here) onSelect()
      else if (p.filters?.length) onFilter([])
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })

  const filters = (p.filters ?? []).filter(id => p.areas.some(a => a.id === id && (a.shared || a.section)))
  const view = filters.length ? ruleView(p.areas, systems.uses, filters) : undefined
  // Filtering closes up the canvas. Hold the card that was clicked where it is.
  const held = useRef<{ id: string; left: number; top: number }>(undefined)
  const at = (id: string) => viewport.current?.querySelector('article[data-node="' + CSS.escape(id) + '"]')?.getBoundingClientRect()
  function filterBy(next: string[], card: string, target?: string) {
    const box = at(card)
    held.current = box && { id: card, left: box.left, top: box.top }
    onFilter(next, target)
  }
  const filterKey = filters.join('\n')
  useLayoutEffect(() => {
    const box = held.current && at(held.current.id)
    if (box) viewport.current!.scrollBy(box.left - held.current!.left, box.top - held.current!.top)
    held.current = undefined
  }, [filterKey])

  // Work out what is drawn first. Connections attach to the nearest drawn node.
  const shown = new Set<string>()
  const roots = trees.filter(tree => !view || view.visible.has(tree.id)).map(tree => {
    const branches = branchesOf(p.areas, tree.id)
    function branch(id: string, name: string, area?: Area): Branch {
      const children = branches.get(id) ?? []
      const definitions = systems.owned.get(id) ?? []
      const uses = systems.uses.get(id) ?? []
      const ordinary = children.filter(child => !definitions.includes(child) && (!view || view.visible.has(child.id)))
      const open = !p.collapsed?.includes(id)
      shown.add(id)
      for (const d of definitions) shown.add(d.id)
      return {
        id, name, area, definitions, uses, open, foldable: ordinary.length > 0,
        children: open ? ordinary.map(child => branch(child.id, child.name, child)) : [],
      }
    }
    return { tree, branches, root: branch(tree.id, tree.name, p.areas.find(a => a.id === tree.id)) }
  })

  const cardOf = (id: string) => cardIn(p.areas, id)
  const names = new Map(p.areas.map(a => [a.id, a.name]))
  // Clicking a section filters the canvas. Links are for whole cards.
  const section = p.areas.find(a => a.id === here && (a.shared || a.section))
  const links = useMemo(() => here && !section ? linksOf(p.areas, here) : [], [p.areas, here, section])
  const drawn = here && shownAt(p.areas, shown, here)
  const selectedCard = drawn && cardOf(drawn)
  const labels = new Map<string, string[]>()
  const lines: { key: string; from: string; to: string }[] = []
  for (const link of links) {
    const from = shownAt(p.areas, shown, link.source)
    const to = shownAt(p.areas, shown, link.target)
    if (!from || !to || cardOf(from) === cardOf(to)) continue
    const other = cardOf(from) === selectedCard ? cardOf(to) : cardOf(from)
    // The card's own title completes the sentence unless the link belongs to a part of it.
    const label = [link.source !== other && names.get(link.source), link.reason, link.target !== other && names.get(link.target)].filter(Boolean).join(' ')
    if (!labels.get(other)?.includes(label)) labels.set(other, [...labels.get(other) ?? [], label])
    const key = from + '\n' + to
    if (!lines.some(l => l.key === key)) lines.push({ key, from, to })
  }
  function faded(id: string) {
    if (!labels.size || !selectedCard || id === selectedCard || labels.has(id)) return false
    return !ancestorsOf(p.areas, id).includes(selectedCard) && !ancestorsOf(p.areas, selectedCard).includes(id)
  }

  function card({ id, name, area, definitions, uses, open, foldable, children }: Branch, branches: Map<string, Area[]>): React.ReactNode {
    const plan = { project: p.id, nodeDir: id, areas: p.areas, onNavigate }
    function section(def: Area, use?: SystemUse) {
      const active = filters.includes(def.id)
      const toggle = () => filterBy(active ? filters.filter(s => s !== def.id) : [...filters, def.id], id, active ? undefined : def.id)
      const local = use?.changes.find(c => c.source.id === id)
      const status = use?.excluded ? 'Excluded' : local?.rule.mode === 'overrides' ? 'Override' : local ? 'Local details' : def.section ? 'Applies here' : 'Inherited'
      return <section key={def.id} className={'flat-section' + (use ? ' inherited' : '') + (active ? ' active' : '') + (!use && here === def.id ? ' selected' : '')} aria-label={def.name}
        data-node={use ? undefined : def.id} onClick={e => { e.stopPropagation(); toggle() }}>
        <button className="section-title" aria-label={'Filter by ' + def.name} aria-pressed={active}
          onClick={e => { e.stopPropagation(); toggle() }}>{def.name}</button>
        {!use && preview?.has(def.id) && <small className="preview-tag">Preview · {preview.get(def.id)}</small>}
        {use ? <>
          <button className="source-location" aria-label={'Open ' + def.name + ' on ' + use.owner.name}
            onClick={e => { e.stopPropagation(); onNavigate(def.id) }}>{status}{status === 'Inherited' ? ' from ' : ' · '}{use.owner.name}</button>
          {use.changes.map(({ source, rule }) => <div key={source.id}>
            {source.id !== id && <button className="source-location" onClick={e => { e.stopPropagation(); onNavigate(source.id) }}>{source.name}</button>}
            {rule.text && <p><NodeText text={rule.text} plan={{ ...plan, nodeDir: source.id }} /></p>}
          </div>)}
        </> : flatContent(def)}
      </section>
    }
    // Older plans stored component details in child files. Keep their addresses and read them inline.
    function flatContent(part: Area): React.ReactNode {
      return <React.Fragment key={part.id}>
        <div data-node={definitions.includes(part) ? undefined : part.id}>
          <NodeBody area={part} plan={{ ...plan, nodeDir: part.id }} lead={definitions.includes(part) ? undefined : part.name} />
          {part.variations?.map(v => <p key={v.system}><NodeText text={v.text} plan={{ ...plan, nodeDir: part.id }} /></p>)}
        </div>
        {(branches.get(part.id) ?? []).map(flatContent)}
      </React.Fragment>
    }
    const connected = labels.get(id) ?? (labels.size ? undefined : view?.linked.get(id))
    return <li key={id}>
      <article className={'treecard' + (here === id ? ' selected' : '') + (connected ? ' connected' : '') + (faded(id) ? ' faded' : '')}
        aria-label={name} data-node={id} onClick={() => onSelect(id)}>
        {connected && <div className="link-label" title={connected.join('\n')}>
          <span>{connected[0]}</span>{connected.length > 1 && <b>+{connected.length - 1}</b>}
        </div>}
        <div className="cardhead">
          <button className="node-name" aria-pressed={here === id} onClick={e => { e.stopPropagation(); onSelect(id) }}>{name}</button>
          {foldable && <button className="iconbtn" aria-label={(open ? 'Collapse ' : 'Expand ') + name}
            aria-expanded={open} onClick={e => { e.stopPropagation(); onFold(id) }}>
            {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          </button>}
        </div>
        {preview?.has(id) && <small className="preview-tag">Preview · {preview.get(id)}</small>}
        <div className="card-detail">
          {area && <NodeBody area={area} plan={plan} />}
          {definitions.map(d => section(d))}
          {uses.map(u => section(u.definition, u))}
          {area?.variations?.filter(v => !uses.some(u => u.definition.id === v.system)).map(v =>
            <div className="flat-section" key={v.system}>Unresolved system · {v.system}<p>{v.text}</p></div>)}
        </div>
      </article>
      {children.length > 0 && <ul className="branches">{children.map(child => card(child, branches))}</ul>}
    </li>
  }
  return (
    <section className="tree-canvas" aria-label="Project canvas">
      <div className="tree-heading"><h1>{p.name}</h1><CanvasZoom ref={zoom} viewport={viewport} layout={layout} />
        {view && <div className="link-summary">
          <button title="Fit every shown node on screen" onClick={() => zoom.current?.fit()}>
            <ListFilter size={13} />{filters.map(id => names.get(id)).join(' + ')} · {view.nodes.size} {view.nodes.size === 1 ? 'node' : 'nodes'}</button>
          <button className="iconbtn" aria-label="Clear filter" title="Show everything" onClick={() => filterBy([], cardOf(filters[0]))}><X size={13} /></button>
        </div>}
        {!!labels.size && here && <div className="link-summary">
          <button aria-label={'Show everything connected to ' + names.get(here)} title="Fit every connected node on screen"
            onClick={() => zoom.current?.fit([selectedCard!, ...labels.keys()])}>
            <Link2 size={13} />{names.get(here)} · {labels.size} connected</button>
          <button className="iconbtn" aria-label="Clear selection" title="Clear selection" onClick={() => onSelect()}><X size={13} /></button>
        </div>}
        <button className="planner-toggle" aria-controls="planner-sidebar" aria-expanded={!!chat} aria-label={chat ? 'Hide planner' : 'Open planner'} onClick={onToggleChat}><MessageSquare size={14} />Planner</button>
        {preview && <button className="exit-preview" onClick={onExitPreview}>Exit preview</button>}</div>
      <div className="tree-workspace">
      <div className="tree-scroll" ref={viewport}
        onPointerDown={e => {
          const pane = e.currentTarget
          const box = pane.getBoundingClientRect()
          if (e.button || (e.target as Element).closest('.treecard') || e.clientX - box.left > pane.clientWidth || e.clientY - box.top > pane.clientHeight) return
          pane.setPointerCapture(e.pointerId)
          drag.current = { x: e.clientX, y: e.clientY, left: pane.scrollLeft, top: pane.scrollTop, moved: false }
        }}
        onPointerMove={e => {
          const d = drag.current
          if (!d) return
          if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) d.moved = true
          if (d.moved) e.currentTarget.scrollTo(d.left + d.x - e.clientX, d.top + d.y - e.clientY)
        }}
        onPointerUp={() => { if (drag.current && !drag.current.moved) onSelect(); drag.current = undefined }}
        onPointerCancel={() => { drag.current = undefined }}>
        <div className="plan-layout" ref={layout}>
          {roots.map(({ tree, branches, root }) =>
            <ul key={tree.id} className="branches tree-root" aria-label={tree.name + ' tree'}>{card(root, branches)}</ul>)}
          <LinkLines lines={lines} layout={layout} />
        </div>
      </div>
      {chat}
      </div>
    </section>
  )
}
