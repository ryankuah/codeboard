import { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Folder, GitBranch, Plus, Terminal, X } from 'lucide-react'
import '@fontsource-variable/geist'
import '@fontsource/ibm-plex-mono/latin-400.css'
import { ask, conflictsOf, savedConnections, reconcileConnections, readingOf } from './model'
import type { Connection, FeedItem, Project, Workspace } from './model'
import { Canvas } from './canvas'
import { Runner, attachFiles, beginPlanner, bridge, onPlanChanged } from './live'
import type { ProviderStatus } from './live'
import { loadPlan } from './lead'
import { buildStates, isAsset, slug } from './planfs'
import type { Implementation } from './planfs'
import { revealKeys } from './graph'
import { unresolved } from './review'
import { changedBy, decide, overlay, pendingEdits } from './suggest'
import type { Suggestion } from './suggest'
import { reviewBusy } from './routing'
import { Activity } from './activity'
import { Prompt } from './prompt'
import type { PromptAt } from './prompt'
import { ConnectionPanel, ConnectionsModal } from './connections'
import { NodeEditor } from './editor'
import type { Editing } from './editor'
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
    const connections: Connection[] = savedConnections(stored?.connections)
    const activeConnection = connections.some((c) => c.id === stored.activeConnection) ? stored.activeConnection : connections[0]?.id ?? ''
    // Boards from before nodes and relationships are not carried over. Connections are.
    const projects = stored?.version === 11 && Array.isArray(stored.projects) ? stored.projects : []
    const ws: Workspace = { version: 11, active: stored?.active ?? '', projects, connections, activeConnection }
    return ws.projects.length ? ws : withBlankProject(ws)
  } catch {
    /* Start empty if saved data cannot be read. */
  }
  return withBlankProject({ version: 11, active: '', projects: [], connections: [], activeConnection: '' })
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
  const [activityOpen, setActivityOpen] = useState(() => { try { return localStorage.getItem('codeboard.activity.expanded') === 'true' } catch { return false } })
  const [reveal, setReveal] = useState(0)
  const [showing, setShowing] = useState<{ ids: string[]; n: number }>()
  const [prompt, setPrompt] = useState<PromptAt>()
  /** The request whose changes are marked on the board. */
  const [highlight, setHighlight] = useState<string>()
  const [builds, setBuilds] = useState<Record<string, Implementation>>({})
  function expandActivity(open: boolean) {
    setActivityOpen(open)
    try { localStorage.setItem('codeboard.activity.expanded', String(open)) } catch { /* Kept for this visit only. */ }
  }
  const [creating, setCreating] = useState<string>()
  const [nodeName, setNodeName] = useState('')
  // Opened sections live only as long as the app is open, so each visit builds the tree again.
  const [opened, setOpened] = useState<Record<string, string[]>>({})
  const [editing, setEditing] = useState<Editing>()
  const [creation, setCreation] = useState<FeedItem['create']>()
  const createDialog = useRef<HTMLDialogElement>(null)
  const [connectionsOpen, setConnectionsOpen] = useState(false)
  const [renaming, setRenaming] = useState<string>()
  const [saveError, setSaveError] = useState(false)
  const [liveError, setLiveError] = useState<Record<string, string>>({})
  const wsRef = useRef(ws)
  wsRef.current = ws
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
        const [files, built] = await Promise.all([agent.plan.read(id), agent.plan.implementation?.(id)])
        if (revisions.get(id) !== revision) return
        setWs((old) => ({ ...old, projects: old.projects.map((project) =>
          project.id === id ? loadPlan(project, files, Date.now()) : project) }))
        if (built) setBuilds(old => ({ ...old, [id]: built }))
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
      if (wsRef.current.projects.some((project) => project.id === id)) void reloadPlan(id)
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

  const turns = p.feed.filter(f => f.role === 'lead')
  // Open proposals are drawn on the board where they would go.
  const view = useMemo(() => overlay(p.areas, p.assets, p.feed, id => reviewBusy(p, id)), [p])
  const areas = view.areas
  const places = new Map<string, string>(areas.map(x => [x.id, x.name]))
  const here = places.has(hereMap[p.id]) ? hereMap[p.id] : undefined
  // A suggested node cannot be written to until it is accepted.
  const target = p.areas.some(x => x.id === here) ? here : undefined
  // A message from a right-click is about that node, or the whole board.
  const asked = prompt?.node && p.areas.some(x => x.id === prompt.node) ? prompt.node : undefined
  const promptTitle = asked ? places.get(asked)! : p.name
  const draftKey = JSON.stringify([p.id, asked ?? '', creation])
  const draft = drafts[draftKey] ?? ''
  const setDraft = (text: string) => setDrafts(old => ({ ...old, [draftKey]: text }))
  const openedHere = useMemo(() => new Set(opened[p.id] ?? []), [opened, p.id])
  const toggleSection = (key: string) => setOpened(old => {
    const list = old[p.id] ?? []
    return { ...old, [p.id]: list.includes(key) ? list.filter(k => k !== key) : [...list, key] }
  })
  const focus = (id: string, revealNode = false) => {
    setHereMap((old) => ({ ...old, [p.id]: id }))
    if (!revealNode) return
    const keys = revealKeys(areas, id)
    if (keys.length) setOpened(old => ({ ...old, [p.id]: [...new Set([...(old[p.id] ?? []), ...keys])] }))
    setReveal(n => n + 1)
  }

  function newNode(id: string) {
    setCreating(id)
    setNodeName('')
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
    if (!text) return
    if (!ws.activeConnection) { manage(); return }
    resumePlanning()
    update((project) => ask(project, text, { ...(asked ? { here: asked } : {}), create: asked ? creation : undefined }).p)
    setDraft('')
    closePrompt()
  }
  function openPrompt(at: PromptAt) {
    setCreation(undefined)
    setPrompt(at)
  }
  function closePrompt() {
    setPrompt(undefined)
    setCreation(undefined)
  }
  // "/" asks about the selected card, or the whole board.
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey || prompt || document.querySelector('dialog[open]')) return
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable]')) return
      event.preventDefault()
      const card = target && document.querySelector('article[data-node="' + CSS.escape(target) + '"]')
      const box = (card || document.querySelector('.tree-viewport'))?.getBoundingClientRect()
      if (!box) return
      openPrompt(card ? { node: target, path: card.getAttribute('data-path') ?? undefined, x: box.left + 24, y: box.top + 34 }
        : { x: box.left + box.width / 2 - 170, y: box.top + box.height / 3 })
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })

  const built = useMemo(() => buildStates(builds[p.id]), [builds, p.id])
  async function markBuilt(nodes: string[], done: boolean) {
    const project = p.id
    try {
      const next = await agent!.plan.markImplemented!(project, nodes, done)
      setBuilds(old => ({ ...old, [project]: next }))
    } catch (e) {
      setLiveError(old => ({ ...old, [project]: e instanceof Error ? e.message : String(e) }))
    }
  }

  async function attach(id: string, files: File[]) {
    const project = p.id
    const usable = files.filter(f => isAsset(f.name))
    const fail = (message: string) => setLiveError(old => ({ ...old, [project]: message }))
    if (!usable.length) { if (files.length) fail('Only images and HTML files can be added to a node.'); return }
    try {
      const read = await Promise.all(usable.map(async f => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })))
      await attachFiles(agent!.plan, project, id, read)
      fail(usable.length < files.length ? 'Only images and HTML files can be added to a node.' : '')
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e))
    }
  }
  const canAttach = !!agent
  const canEdit = canAttach && !!p.live?.planDir
  async function saveEdits(changes: Parameters<NonNullable<typeof agent>['plan']['edit']>[1], message: string) {
    const project = p.id
    await agent!.plan.edit(project, changes, message)
    const [files, done] = await Promise.all([agent!.plan.read(project), agent!.plan.implementation?.(project)])
    setWs(old => ({ ...old, projects: old.projects.map(x => x.id === project ? loadPlan(x, files, Date.now()) : x) }))
    if (done) setBuilds(old => ({ ...old, [project]: done }))
  }
  const attachTo = canAttach && target && p.areas.some(a => a.id === target) ? target : undefined
  useEffect(() => {
    if (!attachTo) return
    function paste(event: ClipboardEvent) {
      const files = [...event.clipboardData?.files ?? []].filter(f => isAsset(f.name))
      if (!files.length || document.querySelector('dialog[open]')) return
      event.preventDefault()
      void attach(attachTo!, files)
    }
    window.addEventListener('paste', paste)
    return () => window.removeEventListener('paste', paste)
  }, [attachTo, p.id])

  function resetChatView() {
    closePrompt()
    setHighlight(undefined)
  }
  function visit(id: string) {
    if (areas.some(a => a.id === id)) focus(id, true)
  }
  const suggested = (item: string) => [...view.nodes].filter(([, s]) => s.item === item).map(([id]) => id)
  const openTo = (ids: string[]) => {
    const keys = ids.flatMap(id => revealKeys(areas, id))
    if (keys.length) setOpened(old => ({ ...old, [p.id]: [...new Set([...(old[p.id] ?? []), ...keys])] }))
  }
  // Marking a request's changes opens the way to them and fits them on screen. The marks follow the request as it changes.
  const highlighted = p.feed.find(f => f.id === highlight)
  const marked = useMemo(() => highlighted ? new Set(changedBy(highlighted).filter(id => places.has(id))) : undefined, [highlighted, areas])
  function highlightRequest(item?: FeedItem) {
    setHighlight(item?.id)
    if (!item) return
    const ids = changedBy(item).filter(id => places.has(id))
    openTo(ids)
    if (ids.length) setShowing({ ids, n: Date.now() })
  }
  useEffect(() => {
    if (!highlight) return
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open]')) setHighlight(undefined)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [highlight])
  // A proposal that arrives opens the sections its suggestions sit in. After a restart every section starts closed,
  // and closed sections holding suggestions are marked.
  const opening = useRef<Set<string>>(undefined)
  opening.current ??= new Set(ws.projects.flatMap(x => x.feed.filter(f => f.turn?.review?.status === 'ready').map(f => f.id)))
  useEffect(() => {
    const fresh = p.feed.filter(f => f.turn?.review?.status === 'ready' && !opening.current!.has(f.id))
    for (const f of fresh) opening.current!.add(f.id)
    openTo(fresh.flatMap(f => suggested(f.id)))
  }, [p.feed])
  function decideSuggestion(s: Suggestion, choice: 'accept' | 'reject') {
    update(project => {
      if (reviewBusy(project, s.item)) return project
      const out = structuredClone(project)
      const source = out.feed.find(f => f.id === s.item)
      const review = source?.turn?.review
      if (!source || review?.status !== 'ready') return project
      if (choice === 'reject') { decide(review, s.paths, 'rejected'); return out }
      if (review.conflicts.length) return project
      const paths = pendingEdits(review).filter(e => s.paths.includes(e.path)).map(e => e.path)
      return paths.length ? ask(out, 'Accept suggestion', { here: source.here, applies: source.id, accepts: paths }).p : project
    })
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
      if (action === 'discard') { decide(review, review.edits.map(e => e.path), 'rejected'); return out }
      if (unresolved(review)) return project
      if (action === 'apply' && (review.status !== 'ready' || review.conflicts.length)) return project
      return ask(out, action === 'apply' ? 'Apply changes' : source.message!, {
        here: source.here, create: source.create,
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
              {conflictsOf(project).length > 0 && <i className="dot amber" title="Decision needed" />}
            </div>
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
        {areas.length || p.seeds?.length || p.feed.length ?
          <div className="body">
            <Canvas key={p.id} p={{ ...p, areas, assets: view.assets }} here={here} opened={openedHere} onToggle={toggleSection}
              onSelect={id => { if (id) focus(id); else setHereMap(old => ({ ...old, [p.id]: '' })) }}
              reveal={reveal} suggestions={view} onDecide={decideSuggestion} showing={showing}
              onAttach={canAttach ? attach : undefined}
              onEdit={canEdit ? setEditing : undefined}
              onPrompt={openPrompt} built={built} folder={builds[p.id]?.folder} highlight={marked}
              onMark={canEdit && builds[p.id]?.folder ? markBuilt : undefined}
              activity={<Activity key={p.id} project={p.name} turns={turns} areas={areas}
                isBusy={id => reviewBusy(p, id)} expanded={activityOpen} onExpand={expandActivity}
                highlighted={highlight} onHighlight={highlightRequest}
                onVisit={visit} onAction={reviewAction} onAnswer={answer}
                onResume={paused.has(p.id) && turns.some(f => f.pending !== undefined && !f.applies && f.leadRun === undefined) ? () => {
                  if (!ws.activeConnection) { manage(); return }
                  resumePlanning()
                } : undefined} />}
              onNavigate={id => focus(id, true)} />
            {prompt && <Prompt at={prompt} title={promptTitle} canCreate={!!asked} create={!!creation}
              onCreate={on => setCreation(on && asked ? { under: asked } : undefined)}
              draft={draft} onDraft={setDraft} onSend={() => send(draft)} onClose={closePrompt} />}
          </div> : <section className="blank-project">
          <GitBranch size={28} /><h1>{p.name}</h1>
          <button className="action" onClick={() => newNode(p.id)}><Plus size={15} />Create first node</button>
        </section>}
      </main>

      {editing && <NodeEditor key={p.id + JSON.stringify(editing, (_k, v) => typeof v === 'function' ? undefined : v)} editing={editing} areas={p.areas}
        read={() => agent!.plan.read(p.id)} save={saveEdits}
        onDone={result => {
          setEditing(undefined)
          if (result?.open?.length) setOpened(old => ({ ...old, [p.id]: [...new Set([...(old[p.id] ?? []), ...result.open!])] }))
          if (result?.id) { setHereMap(old => ({ ...old, [p.id]: result.id! })); setReveal(n => n + 1) }
        }} />}

      <dialog ref={createDialog} className="modal tree-dialog" aria-label="New node" onClose={() => setCreating(undefined)}>
        <form onSubmit={(e) => {
          e.preventDefault()
          const name = nodeName.trim()
          if (!name || !creating) return
          const owner = ws.projects.find(x => x.id === creating)
          if (!owner) return
          const used = new Set([...owner.areas.map(a => a.id), ...(owner.seeds ?? []).map(n => n.id)])
          let id = slug(name)
          for (let n = 2; used.has(id); n++) id = slug(name) + '-' + n
          setWs((old) => ({ ...old, active: creating, projects: old.projects.map((x) => x.id === creating ? { ...x, seeds: [...(x.seeds ?? []), { id, name }] } : x) }))
          setHereMap(old => ({ ...old, [creating]: id }))
          resetChatView()
          createDialog.current?.close()
        }}>
          <label>Node name<input autoFocus value={nodeName} maxLength={80} placeholder="e.g. Life" onChange={(e) => setNodeName(e.target.value)} /></label>
          <div><button type="button" className="action secondary" onClick={() => createDialog.current?.close()}>Cancel</button>
            <button className="action" disabled={!nodeName.trim()}>Create node</button></div>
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
