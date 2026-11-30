import React, { useEffect, useMemo, useRef } from 'react'
import { ChevronDown, ChevronRight, GitBranch, Link2, MessageSquare } from 'lucide-react'
import type { Area, PlanTree, Project } from './model'
import { NodeText } from './text'
import type { PlanContext } from './text'
import { CanvasZoom } from './canvas-zoom'
import { branchesOf } from './trees'
import { participantsOf, projectSystems, systemsOf } from './systems'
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
  tree: PlanTree
  here: string
  onSelect: (id: string) => void
  onNavigate: (id: string) => void
  onFilter: (id: string, filters: string[], target: string) => void
  onFold: (id: string) => void
  chat: React.ReactNode
  onToggleChat: () => void
  preview?: ReadonlyMap<string, string>
  reveal: number
  onExitPreview: () => void
}

export function Canvas({ p, tree, here, onSelect, onNavigate, onFilter, onFold, chat, onToggleChat, preview, onExitPreview, reveal }: Props) {
  const systems = useMemo(() => systemsOf(p.areas), [p.areas])
  const viewport = useRef<HTMLDivElement>(null)
  const layout = useRef<HTMLDivElement>(null)
  useEffect(() => {
    viewport.current?.querySelector('[data-node="' + CSS.escape(here) + '"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [here, reveal])
  const branches = branchesOf(p.areas, tree.id)
  const root = p.areas.find((a) => a.id === tree.id)
  function branch(id: string, name: string, area?: Area, projected?: ReturnType<typeof projectSystems>): React.ReactNode {
    const children = branches.get(id) ?? []
    const definitions = systems.owned.get(id) ?? []
    const uses = systems.uses.get(id) ?? []
    const sections = [...definitions, ...uses.map(u => u.definition)]
    const selected = (p.systemFilters?.[id] ?? []).filter(s => sections.some(d => d.id === s))
    const view = selected.length ? projectSystems(id, selected, branches, systems.uses) : projected
    const ordinary = children.filter(child => !definitions.includes(child))
    const shown = ordinary.filter(child => !view || view.visible.has(child.id))
    const open = !p.collapsed?.includes(id)
    const plan = { project: p.id, nodeDir: id, areas: p.areas, onNavigate }
    const external = new Set(definitions.filter(d => selected.includes(d.id)).flatMap(def =>
      participantsOf(def).filter(target => target !== id && !view?.visible.has(target)
        && systems.uses.get(target)?.some(use => use.definition.id === def.id && !use.excluded))))
    function section(def: Area, use?: SystemUse) {
      const active = selected.includes(def.id)
      const toggle = () => {
        const filters = active ? selected.filter(s => s !== def.id) : [...selected, def.id]
        onFilter(id, filters, use || active ? id : def.id)
      }
      const local = use?.changes.find(c => c.source.id === id)
      const status = use?.excluded ? 'Excluded' : local?.rule.mode === 'overrides' ? 'Override' : local ? 'Local details' : def.section ? 'Applies here' : 'Inherited'
      return <section key={def.id} className={'flat-section' + (active ? ' active' : '') + (!use && here === def.id ? ' selected' : '')} aria-label={def.name}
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
    return <li key={id}>
      <article className={'treecard' + (here === id ? ' selected' : '')} aria-label={name} data-node={id} onClick={() => onSelect(id)}>
        <div className="cardhead">
          <button className="node-name" aria-pressed={here === id} onClick={e => { e.stopPropagation(); onSelect(id) }}>{name}</button>
          {(ordinary.length > 0 || external.size > 0) && <button className="iconbtn" aria-label={(open ? 'Collapse ' : 'Expand ') + name}
            aria-expanded={open} onClick={e => { e.stopPropagation(); onFold(id) }}>
            {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          </button>}
        </div>
        {preview?.has(id) && <small className="preview-tag">Preview · {preview.get(id)}</small>}
        {area && <NodeBody area={area} plan={plan} />}
        {definitions.map(d => section(d))}
        {uses.map(u => section(u.definition, u))}
        {area?.variations?.filter(v => !uses.some(u => u.definition.id === v.system)).map(v =>
          <div className="flat-section" key={v.system}>Unresolved system · {v.system}<p>{v.text}</p></div>)}
      </article>
      {open && (shown.length > 0 || external.size > 0) && <ul className="branches">
        {shown.map(child => branch(child.id, child.name, child, view))}
        {[...external].map(target => <li key={target}><button className="treecard linked-child" title={target}
          onClick={() => onNavigate(target)}><Link2 size={13} /> {p.areas.find(a => a.id === target)?.name ?? target}</button></li>)}
      </ul>}
    </li>
  }
  return (
    <section className="tree-canvas" aria-label="Tree canvas">
      <div className="tree-heading"><GitBranch size={16} /><h1>{tree.name}</h1><CanvasZoom viewport={viewport} layout={layout} />
        <button className="planner-toggle" aria-controls="planner-sidebar" aria-expanded={!!chat} aria-label={chat ? 'Hide planner' : 'Open planner'} onClick={onToggleChat}><MessageSquare size={14} />Planner</button>
        {preview && <button className="exit-preview" onClick={onExitPreview}>Exit preview</button>}</div>
      <div className="tree-workspace">
      <div className="tree-scroll" ref={viewport}>
        <div className="plan-layout" ref={layout}>
          <ul className="branches tree-root" aria-label="Main tree">{branch(tree.id, tree.name, root)}</ul>
        </div>
      </div>
      {chat}
      </div>
    </section>
  )
}
