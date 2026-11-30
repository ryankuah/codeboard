import { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowUp, Folder, GitBranch, Plus, Terminal, X } from 'lucide-react'
import '@fontsource-variable/geist'
import '@fontsource/ibm-plex-mono/latin-400.css'
import { ask, conflictsOf, savedConnections, reconcileConnections, readingOf } from './model'
import type { Connection, FeedItem, Project, Workspace } from './model'
import { Canvas } from './canvas'
import { Runner, beginPlanner, bridge, onPlanChanged } from './live'
import type { ProviderStatus } from './live'
import { loadPlan } from './lead'
import { addTree, ancestorsOf, treeOfNode, treeOfTurn, treesOf } from './trees'
import { participantsOf } from './systems'
import type { Review } from './review'
import { previewAreas, unresolved } from './review'
import { reviewBusy } from './routing'
import { TreeChat } from './nodechat'
import { ConnectionPanel, ConnectionsModal } from './connections'
import './style.css'

const storageKey = 'codeboard.workspace.v1'
const agent = bridge()

function withBlankProject(ws: Workspace): Workspace {
  let n = 1
  while (ws.projects.some((p) => p.name === `Project ${n}`)) n++
  const project = beginPlanner(`Project ${n}`)
  return { ...ws, active: project.id, projects: [...ws.projects, project] }
}

function load(): Workspace {
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey) || 'null')
    if (stored?.version === 10 && Array.isArray(stored.projects)) {
      const connections: Connection[] = savedConnections(stored.connections)
      const activeConnection = connections.some((c) => c.id === stored.activeConnection) ? stored.activeConnection : connections[0]?.id ?? ''
      const ws = { ...stored, connections, activeConnection }
      return ws.projects.length ? ws : withBlankProject(ws)
    }
  } catch {
    /* Start empty if saved data cannot be read. */
  }
  return withBlankProject({ version: 10, active: '', projects: [], connections: [], activeConnection: '' })
}

function App() {
  const [ws, setWs] = useState<Workspace>(load)
  const [providers, setProviders] = useState<ProviderStatus[]>([])
  const [connecting, setConnecting] = useState('')
  const [connectionError, setConnectionError] = useState('')
  const setupId = useRef('')
  // Restored requests can still be reviewed locally. Starting a CLI again needs a user action.
  const [paused, setPaused] = useState(() => new Set(ws.projects.filter(p => readingOf(p).length).map(p => p.id)))
  const pausedRef = useRef(paused)
  pausedRef.current = paused
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [hereMap, setHereMap] = useState<Record<string, string>>({})
  const [chatOpen, setChatOpen] = useState(() => localStorage.getItem('codeboard.planner.collapsed') !== 'true')
  const [pinned, setPinned] = useState<{ project: string; tree: string }>()
  const [inspection, setInspection] = useState<{ id: string; status: Review['status'] }>()
  const [reveal, setReveal] = useState(0)
  function toggleChat(open: boolean) {
    setChatOpen(open)
    localStorage.setItem('codeboard.planner.collapsed', String(!open))
    if (!open) setInspection(undefined)
  }
  const [creating, setCreating] = useState<string>()
  const [treeName, setTreeName] = useState('')
  const [creation, setCreation] = useState<FeedItem['create']>()
  const createDialog = useRef<HTMLDialogElement>(null)
  const [connectionsOpen, setConnectionsOpen] = useState(false)
  const [renaming, setRenaming] = useState<string>()
  const [saveError, setSaveError] = useState(false)
  const [liveError, setLiveError] = useState<Record<string, string>>({})
  const wsRef = useRef(ws)
  wsRef.current = ws
  const input = useRef<HTMLTextAreaElement>(null)
  const modal = useRef<HTMLDialogElement>(null)

  const p = ws.projects.find((project) => project.id === ws.active) ?? ws.projects[0]

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(ws))
      setSaveError(false)
    } catch {
      setSaveError(true)
    }
  }, [ws])

  async function connect(conn: Connection) {
    if (!agent || setupId.current) return
    setupId.current = conn.id
    setConnectionError('')
    setConnecting(conn.name)
    try {
      const status = await agent.connect(conn)
      if (setupId.current !== conn.id) return
      const saved = wsRef.current.connections.find(c => c.id === conn.id)
      const selected = saved ? reconcileConnections([saved], [status])[0] : conn
      const ready = { ...selected, model: selected.model || status.defaultModel, catalog: status.modelOptions }
      setWs(old => ({
        ...old, activeConnection: ready.id,
        connections: old.connections.some(c => c.id === ready.id)
          ? old.connections.map(c => c.id === ready.id ? ready : c) : [...old.connections, ready],
      }))
      setConnectionsOpen(false)
    } catch (error) {
      if (setupId.current === conn.id) setConnectionError(error instanceof Error ? error.message : String(error))
    } finally {
      if (setupId.current === conn.id) {
        setupId.current = ''
        setConnecting('')
      }
    }
  }

  useEffect(() => {
    if (!agent) return
    void agent.detect().then(result => setProviders(result.providers)).catch(() => {})

    // Publish the settled snapshot only. The planner can roll back provisional edits on conflict.
    const revisions = new Map<string, number>()
    const reloadPlan = async (id: string) => {
      const revision = (revisions.get(id) ?? 0) + 1
      revisions.set(id, revision)
      try {
        const files = await agent.plan.read(id)
        setWs((old) => ({ ...old, projects: old.projects.map((project) =>
          project.id === id && revisions.get(id) === revision && !readingOf(project).some(f => f.leadRun !== undefined && !f.draftRun)
            ? loadPlan(project, files, Date.now()) : project) }))
      } catch (e) {
        setLiveError((old) => ({ ...old, [id]: String(e) }))
      }
    }
    for (const project of wsRef.current.projects) {
      if (!project.live?.planDir) continue
      void agent.plan.watch?.(project.id).catch(() => undefined)
      void reloadPlan(project.id)
    }
    const stopWatch = onPlanChanged((id) => {
      if (wsRef.current.projects.some((project) => project.id === id && !readingOf(project).some(f => f.leadRun !== undefined && !f.draftRun))) void reloadPlan(id)
    })
    const runner = new Runner(
      agent,
      (id, fn) => {
        setLiveError((old) => (old[id] ? { ...old, [id]: '' } : old))
        setWs((old) => ({ ...old, projects: old.projects.map((project) => (project.id === id ? fn(project) : project)) }))
      },
      (id, message) => setLiveError((old) => ({ ...old, [id]: message })),
    )
    const timer = setInterval(() => runner.tick(wsRef.current, pausedRef.current), 1000)
    return () => {
      stopWatch()
      clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    if (connectionsOpen) {
      if (!modal.current?.open) modal.current?.showModal()
    } else modal.current?.close()
  }, [connectionsOpen])

  function close() {
    if (setupId.current) {
      setupId.current = ''
      void agent?.cancelConnect().catch(() => {})
      setConnecting('')
    }
    setConnectionError('')
    setConnectionsOpen(false)
  }
  function manage() {
    setConnectionError('')
    setConnectionsOpen(true)
  }
  const update = (fn: (project: Project) => Project) => {
    setWs((old) => ({ ...old, projects: old.projects.map((project) => (project.id === p.id ? fn(project) : project)) }))
  }

  const trees = treesOf(p)
  const tree = trees.find((t) => t.id === p.activeTree) ?? trees[0]
  const scope = JSON.stringify([p.id, tree?.id])
  const chatTree = (pinned?.project === p.id && trees.find(t => t.id === pinned.tree)) || tree
  const turns = p.feed.filter(f => f.role === 'lead' && treeOfTurn(f) === chatTree?.id)
  const inspectedTurn = p.feed.find(f => f.id === inspection?.id)
  const review = inspectedTurn?.turn?.review
  const preview = review && review.status === inspection?.status ? review : undefined
  const areas = useMemo(() => preview ? previewAreas(p.areas, preview) : p.areas, [p.areas, preview])
  const selected = areas.find(a => a.id === hereMap[scope] && treeOfNode(a.id) === tree?.id)
  const here = selected?.id ?? tree?.id
  const chatScope = JSON.stringify([p.id, chatTree?.id])
  const targetId = preview ? inspectedTurn?.here : hereMap[chatScope]
  const chatNode = p.areas.find(a => a.id === targetId) ?? p.areas.find(a => a.id === chatTree?.id)
  const hereTitle = chatNode?.name ?? chatTree?.name
  const sectionIds = new Set(p.areas.filter(a => a.shared || a.section).map(a => a.id))
  const inSystem = chatNode && [chatNode.id, ...ancestorsOf(p.areas, chatNode.id)].some(id => sectionIds.has(id))
  const draftKey = JSON.stringify([chatScope, creation])
  const draft = drafts[draftKey] ?? ''
  const setDraft = (text: string) => setDrafts(old => ({ ...old, [draftKey]: text }))
  const focus = (id: string, addChild = false, revealNode = false, visibleAreas = areas) => {
    const target = treeOfNode(id)
    setCreation(addChild ? { under: id } : undefined)
    if (revealNode) setReveal(n => n + 1)
    setHereMap((old) => ({ ...old, [JSON.stringify([p.id, target])]: id }))
    update((project) => {
      const ancestors = ancestorsOf(visibleAreas, id)
      const collapsed = project.collapsed?.filter((parent) => {
        if (parent === id) return !addChild
        return !ancestors.includes(parent)
      })
      const systemFilters = { ...project.systemFilters }
      if (revealNode || addChild) for (const parent of ancestors) delete systemFilters[parent]
      if (addChild) delete systemFilters[id]
      return { ...project, activeTree: target, collapsed, systemFilters }
    })
  }

  function newTree(id: string) {
    setCreating(id)
    setTreeName('')
    createDialog.current?.showModal()
  }

  function resumePlanning() {
    setPaused(current => {
      if (!current.has(p.id)) return current
      const next = new Set(current)
      next.delete(p.id)
      return next
    })
  }

  function send(message: string) {
    const text = message.trim()
    if (!text || !chatTree) return
    if (!ws.activeConnection) { manage(); return }
    resumePlanning()
    update((project) => ask(project, text, {
      tree: chatTree.id, here: chatNode?.id ?? chatTree.id, create: creation,
    }).p)
    setDraft('')
    setCreation(undefined)
    input.current?.focus()
  }

  function resetChatView() {
    setCreation(undefined)
    setPinned(undefined)
    setInspection(undefined)
  }
  function visit(item: FeedItem, id: string, showPreview: boolean) {
    const proposal = showPreview ? item.turn?.review : undefined
    const visible = proposal ? previewAreas(p.areas, proposal) : p.areas
    if (!visible.some(a => a.id === id)) return
    setPinned({ project: p.id, tree: treeOfTurn(item) })
    setInspection(proposal ? { id: item.id, status: proposal.status } : undefined)
    focus(id, false, true, visible)
  }
  function reviewAction(item: FeedItem, action: 'apply' | 'revise' | 'discard') {
    if (action === 'revise') {
      if (!ws.activeConnection) { manage(); return }
      resumePlanning()
    }
    update(project => {
      if (reviewBusy(project, item.id)) return project
      const out = structuredClone(project)
      const source = out.feed.find(f => f.id === item.id)
      const review = source?.turn?.review
      if (!source || !review || !['ready', 'stale'].includes(review.status)) return project
      if (action === 'discard') { review.status = 'discarded'; return out }
      if (unresolved(review)) return project
      if (action === 'apply' && (review.status !== 'ready' || review.conflicts.length)) return project
      return ask(out, action === 'apply' ? 'Apply changes' : source.message!, {
        tree: treeOfTurn(source), here: source.here, create: source.create,
        ...(action === 'apply' ? { applies: source.id } : { revises: source.id }),
      }).p
    })
  }
  function answer(item: FeedItem, index: number, value: string) {
    update(project => {
      if (reviewBusy(project, item.id)) return project
      const out = structuredClone(project)
      const review = out.feed.find(f => f.id === item.id)?.turn?.review
      if (review && ['ready', 'stale'].includes(review.status) && review.conflicts[index]) review.conflicts[index].answer = value
      return out
    })
  }
  return (
    <div className="shell">
      <aside className="side">
        <div className="rail drag" />
        <div className="brand">
          <span className="brandicon">
            <Terminal size={20} strokeWidth={2.8} />
          </span>
          Codeboard
        </div>
        <div className="navtitle">
          <span>Projects</span>
          <button className="iconbtn" aria-label="New project" title="New project" onClick={() => { setWs(withBlankProject); resetChatView() }}><Plus size={15} /></button>
        </div>
        <nav aria-label="Projects">
          {ws.projects.map((project) => <div key={project.id}>
            <div className="project-row">
              {renaming === project.id ? <input autoFocus aria-label="Project name" className="project chosen" defaultValue={project.name} maxLength={64}
                onFocus={(e) => e.target.select()}
                onBlur={(e) => {
                  const name = e.target.value.trim()
                  if (name) setWs((old) => ({ ...old, projects: old.projects.map((item) => item.id === project.id ? { ...item, name } : item) }))
                  setRenaming(undefined)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur()
                  if (e.key === 'Escape') { e.currentTarget.value = project.name; e.currentTarget.blur() }
                }} /> : <button className="project" title="Double-click or press F2 to rename"
                  onDoubleClick={() => setRenaming(project.id)} onKeyDown={(e) => { if (e.key === 'F2') setRenaming(project.id) }}
                  onClick={() => { setWs((old) => ({ ...old, active: project.id })); resetChatView() }}>
                <Folder size={15} /><span>{project.name}</span>
              </button>}
              <button className="iconbtn" title="New tree" aria-label={'New tree in ' + project.name} onClick={() => newTree(project.id)}><Plus size={14} /></button>
            </div>
            {treesOf(project).map((t) => {
              const current = p.id === project.id && tree?.id === t.id
              const waiting = conflictsOf(project).some((f) => treeOfTurn(f) === t.id)
              return <button key={t.id} aria-label={t.name} aria-description={waiting ? 'Decision needed' : undefined} className={'project tree-link' + (current ? ' chosen' : '')} aria-current={current ? 'page' : undefined}
                onClick={() => {
                  setWs((old) => ({ ...old, active: project.id, projects: old.projects.map((x) => x.id === project.id ? { ...x, activeTree: t.id } : x) }))
                  resetChatView()
                }}>
                <GitBranch size={14} /><span>{t.name}</span>{waiting && <i className="dot amber" title="Decision needed" />}
              </button>
            })}
          </div>)}
        </nav>
        <div className="sidefoot">
          <ConnectionPanel
            connections={ws.connections}
            activeId={ws.activeConnection}
            providers={providers}
            error={liveError[p.id]}
            onSelect={(id) => setWs((old) => ({ ...old, activeConnection: id }))}
            onModelChange={(id, model) =>
              setWs((old) => ({ ...old, connections: old.connections.map((c) => (c.id === id ? { ...c, model } : c)) }))
            }
            onManage={manage}
          />
        </div>
      </aside>

      <main>
        <div className="dragstrip drag" aria-hidden="true" />
        {saveError && <div className="receipt" role="alert">Local saving is unavailable</div>}
        {tree && here ?
          <div className="body">
            <Canvas p={{ ...p, areas }} tree={tree} here={here} onSelect={id => { setPinned(undefined); focus(id) }}
              reveal={reveal} preview={preview && new Map(preview.edits.map(e => [e.node, e.kind]))}
              onToggleChat={() => toggleChat(!chatOpen)} onExitPreview={() => setInspection(undefined)}
              chat={chatOpen && chatTree && <TreeChat key={chatScope} tree={chatTree.name} turns={turns} areas={p.areas}
                isBusy={id => reviewBusy(p, id)} onClose={() => toggleChat(false)} onVisit={visit} onAction={reviewAction} onAnswer={answer}
                onResume={paused.has(p.id) && turns.some(f => f.pending !== undefined && !f.applies && !f.relationship && f.leadRun === undefined) ? () => {
                  if (!ws.activeConnection) { manage(); return }
                  resumePlanning()
                } : undefined}
                onLegacyAnswer={(item, value) => {
                  if (!ws.activeConnection) { manage(); return }
                  resumePlanning()
                  update(project => ask(project, value, { tree: treeOfTurn(item), here: item.here, answering: item.id }).p)
                }}>
                <div className="compose-target"><span>{creation ? 'New child of ' + hereTitle : hereTitle}</span>
                  {!inSystem && !creation && <button className="compose-add" aria-label={'Add child to ' + hereTitle}
                    onClick={() => { focus(chatNode?.id ?? chatTree.id, true); input.current?.focus() }}><Plus size={12} />Add child</button>}
                  {creation && <button className="iconbtn" aria-label="Cancel new node" onClick={() => setCreation(undefined)}><X size={13} /></button>}
                </div>
                <div className="composer">
                  <textarea
                    aria-label={'Message ' + hereTitle}
                    ref={input}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    placeholder={creation ? 'Describe the child…' : 'Ask a question or suggest a change…'}
                    rows={1}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        send(draft)
                      }
                    }}
                  />
                  <button className="send" title="Send" aria-label="Send" disabled={!draft.trim()} onClick={() => send(draft)}>
                    <ArrowUp size={17} />
                  </button>
                </div>
              </TreeChat>}
              onNavigate={id => focus(id, false, true)}
              onFilter={(id, filters, target) => {
                focus(target)
                update(project => {
                  const opened = new Set([id])
                  for (const section of project.areas.filter(a => a.section && filters.includes(a.id))) {
                    for (const member of participantsOf(section)) {
                      const path = ancestorsOf(project.areas, member)
                      const ownerIndex = path.indexOf(id)
                      if (ownerIndex >= 0) path.slice(0, ownerIndex).forEach(n => opened.add(n))
                    }
                  }
                  return { ...project, collapsed: project.collapsed?.filter(n => !opened.has(n)),
                    systemFilters: { ...project.systemFilters, [id]: filters } }
                })
              }}
              onFold={(id) => {
                if (!p.collapsed?.includes(id) && ancestorsOf(p.areas, here).includes(id)) focus(id)
                update((x) => ({ ...x, systemFilters: { ...x.systemFilters, [id]: [] }, collapsed: x.collapsed?.includes(id) ? x.collapsed.filter((n) => n !== id) : [...(x.collapsed ?? []), id] }))
              }} />
          </div> : <section className="blank-project">
          <GitBranch size={28} /><h1>{p.name}</h1>
          <button className="action" onClick={() => newTree(p.id)}><Plus size={15} />Create first tree</button>
        </section>}
      </main>

      <dialog ref={createDialog} className="modal tree-dialog" aria-label="New tree" onClose={() => setCreating(undefined)}>
        <form onSubmit={(e) => {
          e.preventDefault()
          const name = treeName.trim()
          if (!name || !creating) return
          setWs((old) => ({ ...old, active: creating, projects: old.projects.map((x) => x.id === creating ? addTree(x, name) : x) }))
          resetChatView()
          createDialog.current?.close()
        }}>
          <label>Tree name<input autoFocus value={treeName} maxLength={80} placeholder="e.g. Story lore" onChange={(e) => setTreeName(e.target.value)} /></label>
          <div><button type="button" className="action secondary" onClick={() => createDialog.current?.close()}>Cancel</button>
            <button className="action" disabled={!treeName.trim()}>Create tree</button></div>
        </form>
      </dialog>

      <dialog
        ref={modal}
        className="modal"
        onCancel={close}
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            const r = e.currentTarget.getBoundingClientRect()
            if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close()
          }
        }}
        aria-label="Connections"
      >
        {connectionsOpen && (
          <>
            <div className="modalhead">
              <span>Connections</span>
              <button className="iconbtn" aria-label="Close" onClick={close}>
                <X size={17} />
              </button>
            </div>
            <ConnectionsModal
              connections={ws.connections}
              activeId={ws.activeConnection}
              providers={providers}
              onSelect={(id) => setWs((old) => ({ ...old, activeConnection: id }))}
              onAdd={connect}
              connecting={connecting}
              error={connectionError}
              onRemove={(id) =>
                setWs((old) => {
                  const next = old.connections.filter((c) => c.id !== id)
                  const activeConnection = old.activeConnection === id ? next[0]?.id ?? '' : old.activeConnection
                  return { ...old, connections: next, activeConnection }
                })
              }
            />
          </>
        )}
      </dialog>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
