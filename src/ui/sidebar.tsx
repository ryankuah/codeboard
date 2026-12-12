// The project sidebar: projects, each with its tree of cards (subcards nested under their parent) and an Archived list.
import React, { useEffect, useState } from 'react'
import { Archive, ChevronDown, ChevronRight, FolderOpen, GitBranch, Loader2, MoreHorizontal, Network, Plus, Trash2 } from 'lucide-react'
import { getCardCore } from '../core/cards'
import type { Board, Card, Project } from '../core/model'
import { archivedCards, cardKind, cardOf, childrenOf, isRunning, isThreadCard, rootCards, threadPropsOf } from '../core/model'
import { renderCardIcon } from './card-registry'

export function sidebarCardIcon(c: Card) {
  if (isThreadCard(c) && threadPropsOf(c).forkOf) return <GitBranch size={13} className="item-icon fork" />
  return renderCardIcon(cardKind(c), 13)
}

/** A row in the sidebar's tree, with its attached children underneath. */
function SideNode(props: {
  label: string
  hint: string
  icon: React.ReactNode
  active: boolean
  busy?: boolean
  open: boolean
  onToggle?(): void
  onOpen(): void
  children: React.ReactNode
}) {
  return (
    <li className="side-node">
      <div className={`side-item-row${props.active ? ' on' : ''}`}>
        {props.onToggle ? (
          <button type="button" className="side-twisty" aria-label={props.open ? 'Collapse' : 'Expand'} aria-expanded={props.open} onClick={props.onToggle}>
            {props.open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          </button>
        ) : (
          <span className="side-twisty" aria-hidden="true" />
        )}
        <button type="button" className="side-item" onClick={props.onOpen} aria-current={props.active ? 'page' : undefined} title={props.hint}>
          {props.icon}
          <span className="side-item-name">{props.label}</span>
          {props.busy && <Loader2 size={11} className="spin" />}
        </button>
      </div>
      {props.open && props.onToggle && props.children}
    </li>
  )
}

export function Sidebar(props: {
  projects: Project[]
  boards: Record<string, Board>
  activeId: string
  focusId: string | null
  busy: Set<string>
  openProjectBoard(id: string): void
  openSidebarFrame(projectId: string, cardId: string): void
  restoreArchived(projectId: string, cardId: string): void
  deleteArchived(projectId: string, cardId: string): void
  newProject(): void
  projectMenu(p: Project, rect: DOMRect): void
  footer: React.ReactNode
  /** Sits right after the window's traffic lights, in the sidebar's top row (the sidebar toggle). */
  topControl?: React.ReactNode
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())

  const toggleCollapse = (id: string) => {
    setCollapsed((old) => {
      const next = new Set(old)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleExpanded = (id: string) => {
    setExpanded((old) => {
      const next = new Set(old)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // Opening a child card expands its parent row in the sidebar tree.
  const activeBoard = props.boards[props.activeId]
  useEffect(() => {
    if (!activeBoard || !props.focusId) return
    const up: string[] = []
    const seen = new Set<string>()
    let c = cardOf(activeBoard, props.focusId)
    while (c?.parentId && !seen.has(c.id)) {
      seen.add(c.id)
      up.push(c.parentId)
      c = cardOf(activeBoard, c.parentId)
    }
    if (up.length) setExpanded((old) => (up.every((x) => old.has(x)) ? old : new Set([...old, ...up])))
  }, [props.focusId, props.activeId]) // eslint-disable-line react-hooks/exhaustive-deps

  const cardNode = (p: Project, b: Board, c: Card, isActiveProject: boolean): React.ReactNode => {
    const kids = childrenOf(b, c.id)
    const spec = getCardCore(cardKind(c))
    return (
      <SideNode
        key={c.id}
        label={c.title}
        hint={`${spec.label}: ${c.title}`}
        icon={sidebarCardIcon(c)}
        active={isActiveProject && props.focusId === c.id}
        busy={isRunning(c)}
        open={expanded.has(c.id)}
        onToggle={kids.length ? () => toggleExpanded(c.id) : undefined}
        onOpen={() => props.openSidebarFrame(p.id, c.id)}
      >
        <ul className="side-items nested">{kids.map((k) => cardNode(p, b, k, isActiveProject))}</ul>
      </SideNode>
    )
  }

  return (
    <nav className="side" aria-label="Projects">
      <div className="side-top drag">
        {props.topControl}
        <div className="brand">
          <span className="brandicon">
            <Network size={12} />
          </span>
          <span>Codeboard</span>
        </div>
      </div>
      <div className="side-head">
        <span>Projects</span>
        <button type="button" className="iconbtn" aria-label="Add project" title="Open or create a project folder" onClick={props.newProject}>
          <Plus size={15} />
        </button>
      </div>
      <ul className="side-scroll projects">
        {props.projects.map((p) => {
          const b = props.boards[p.id]
          const isActiveProject = p.id === props.activeId
          const isBoardActive = isActiveProject && !props.focusId
          const isOpen = !collapsed.has(p.id)
          const roots = b ? rootCards(b) : []
          const nonThreads = roots.filter((c) => c.kind !== 'thread')
          const threads = roots.filter((c) => c.kind === 'thread')
          const archived = b ? archivedCards(b) : []
          const archiveKey = `archive:${p.id}`
          const archiveOpen = expanded.has(archiveKey)
          const hasChildren = roots.length > 0 || archived.length > 0

          return (
            <li key={p.id} className="project-group">
              <div className={`project-row${isBoardActive ? ' on' : ''}`}>
                <button
                  type="button"
                  className="chevron-btn"
                  aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${p.name}`}
                  onClick={() => toggleCollapse(p.id)}
                >
                  {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </button>
                <button
                  type="button"
                  className="project-item"
                  onClick={() => props.openProjectBoard(p.id)}
                  aria-current={isBoardActive ? 'page' : undefined}
                  title={p.codebasePath || p.name}
                >
                  <span className="project-name">{p.name}</span>
                  {p.codebasePath && <FolderOpen size={12} className="folder" />}
                  {props.busy.has(p.id) && <Loader2 size={12} className="spin" />}
                </button>
                <button type="button" className="iconbtn" aria-label={`${p.name} options`} onClick={(e) => props.projectMenu(p, e.currentTarget.getBoundingClientRect())}>
                  <MoreHorizontal size={14} />
                </button>
              </div>

              {isOpen && hasChildren && (
                <ul className="side-items" aria-label={`${p.name} elements and threads`}>
                  {b && nonThreads.map((c) => cardNode(p, b, c, isActiveProject))}
                  {b && threads.map((c) => cardNode(p, b, c, isActiveProject))}
                  {archived.length > 0 && (
                    <li className="side-node side-archive">
                      <div className="side-item-row">
                        <button type="button" className="side-item" aria-expanded={archiveOpen} title="Archived cards" onClick={() => toggleExpanded(archiveKey)}>
                          <span className="side-twisty" aria-hidden="true">
                            {archiveOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                          </span>
                          <Archive size={13} className="item-icon thread" />
                          <span className="side-item-name">Archived</span>
                          <span className="side-count">{archived.length}</span>
                        </button>
                      </div>
                      {archiveOpen && (
                        <ul className="side-items nested" aria-label={`${p.name} archived`}>
                          {archived.map((c) => (
                            <li key={c.id} className="side-node">
                              <div className="side-item-row">
                                <span className="side-twisty" aria-hidden="true" />
                                <button type="button" className="side-item" aria-label={`Restore ${c.title}`} title="Put it back on the board" onClick={() => props.restoreArchived(p.id, c.id)}>
                                  {sidebarCardIcon(c)}
                                  <span className="side-item-name">{c.title}</span>
                                </button>
                                <button type="button" className="iconbtn side-row-action" aria-label={`Delete ${c.title}`} title="Delete for good" onClick={() => props.deleteArchived(p.id, c.id)}>
                                  <Trash2 size={12} />
                                </button>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  )}
                </ul>
              )}
            </li>
          )
        })}
      </ul>
      {props.footer}
    </nav>
  )
}
