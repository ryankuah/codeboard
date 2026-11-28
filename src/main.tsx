import React, { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowUp, Folder, Plus, Scale, Terminal, X } from 'lucide-react'
import '@fontsource-variable/geist'
import '@fontsource/ibm-plex-mono/latin-400.css'
import { accept, ask, conflictsOf, defaultConnections, readingOf, readyOf, reconcileConnections, rootOf } from './model'
import type { Connection, FeedItem, Project, Workspace } from './model'
import { Canvas } from './canvas'
import { Runner, bridge, onPlanChanged } from './live'
import type { ProviderStatus } from './live'
import { loadPlan } from './lead'
import { PlannerForm, PlannerSetup } from './setup'
import { ConnectionPanel, ConnectionsModal } from './connections'
import './style.css'

const storageKey = 'codeboard.workspace.v1'
const agent = bridge()

function load(): { ws: Workspace; fresh: boolean } {
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey) || 'null')
    if (stored?.version === 10 && Array.isArray(stored.projects)) {
      const connections: Connection[] = Array.isArray(stored.connections) && stored.connections.length ? stored.connections : defaultConnections()
      const activeConnection = connections.some((c) => c.id === stored.activeConnection) ? stored.activeConnection : connections[0].id
      return { ws: { ...stored, connections, activeConnection }, fresh: false }
    }
  } catch {
    /* Start empty if saved data cannot be read. */
  }
  const connections = defaultConnections()
  return { ws: { version: 10, active: '', projects: [], connections, activeConnection: connections[0].id }, fresh: true }
}

function App() {
  const initial = useRef(load())
  const [ws, setWs] = useState<Workspace>(initial.current.ws)
  const [providers, setProviders] = useState<ProviderStatus[]>([])
  const [refreshingProviders, setRefreshingProviders] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [hereMap, setHereMap] = useState<Record<string, string>>({})
  const [focusRequest, setFocusRequest] = useState(0)
  const [dialog, setDialog] = useState<'new' | 'connections'>()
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

  function refreshProviders(force = false) {
    if (!agent) return
    setRefreshingProviders(true)
    agent
      .detect({ refresh: force })
      .then((res) => {
        setProviders(res.providers)
        setWs((old) => {
          const connections = reconcileConnections(old.connections, res.providers)
          let activeConnection = old.activeConnection
          if (initial.current.fresh && !force) {
            const cur = connections.find((c) => c.id === activeConnection)
            const curOk = cur && res.providers.find((x) => x.id === cur.provider)?.installed
            if (!curOk) {
              const firstOk = res.providers.find((x) => x.installed)
              const match = firstOk && connections.find((c) => c.provider === firstOk.id)
              if (match) activeConnection = match.id
            }
          }
          if (connections === old.connections && activeConnection === old.activeConnection) return old
          return { ...old, connections, activeConnection }
        })
      })
      .catch(() => undefined)
      .finally(() => setRefreshingProviders(false))
  }

  useEffect(() => {
    if (!agent) return
    refreshProviders(false)

    const reloadPlan = (id: string) =>
      agent.plan
        .read(id)
        .then((files) => {
          if (!files.length) return
          setWs((old) => ({
            ...old,
            projects: old.projects.map((project) => (project.id === id && (!project.live?.setup || project.live.map === 'done') ? loadPlan(project, files, Date.now()) : project)),
          }))
        })
        .catch(() => undefined)

    for (const project of wsRef.current.projects) {
      if (!project.live?.planDir) continue
      void agent.plan.watch?.(project.id).catch(() => undefined)
      void reloadPlan(project.id)
    }
    const stopWatch = onPlanChanged((id) => {
      if (wsRef.current.projects.some((project) => project.id === id && project.live?.planDir)) void reloadPlan(id)
    })
    const runner = new Runner(
      agent,
      (id, fn) => {
        setLiveError((old) => (old[id] ? { ...old, [id]: '' } : old))
        setWs((old) => ({ ...old, projects: old.projects.map((project) => (project.id === id ? fn(project) : project)) }))
      },
      (id, message) => setLiveError((old) => ({ ...old, [id]: message })),
    )
    const timer = setInterval(() => runner.tick(wsRef.current), 1000)
    return () => {
      stopWatch()
      clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    if (dialog) {
      if (!modal.current?.open) modal.current?.showModal()
    } else modal.current?.close()
  }, [dialog])

  const close = () => setDialog(undefined)
  const update = (fn: (project: Project) => Project) => {
    if (!p) return
    setWs((old) => ({ ...old, projects: old.projects.map((project) => (project.id === p.id ? fn(project) : project)) }))
  }

  function addPlanner(project: Project) {
    setWs((old) => ({ ...old, active: project.id, projects: [...old.projects, project] }))
    close()
  }

  function navigate(nodeId: string) {
    if (!p) return
    setFocusRequest((n) => n + 1)
    setHereMap((old) => ({ ...old, [p.id]: nodeId }))
  }

  const curRoot = p ? rootOf(p) : undefined
  const hereId = p ? ((hereMap[p.id] && p.areas.some((a) => a.id === hereMap[p.id]) ? hereMap[p.id] : curRoot?.id) ?? curRoot?.id) : undefined
  const hereArea = p && hereId ? p.areas.find((a) => a.id === hereId) : undefined
  const effectiveArea = hereArea && hereArea.kind !== 'root' ? hereArea : undefined
  const draft = p ? drafts[p.id] || '' : ''
  const setDraft = (text: string) => p && setDrafts((old) => ({ ...old, [p.id]: text }))
  const conflict = p ? conflictsOf(p)[0] : undefined
  const inSetup = !!p?.live?.setup && p.live.map !== 'done'

  function send() {
    if (!p) return
    const text = draft.trim()
    if (!text) return
    update((project) => ask(project, text, { here: effectiveArea?.id, answering: conflict?.id }, Date.now()).p)
    setDraft('')
    input.current?.focus()
  }

  function answerOption(item: FeedItem, option: string) {
    update((project) => ask(project, option, { answering: item.id, here: item.turn?.node }, Date.now()).p)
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
          <span>Planners</span>
          <button className="iconbtn" title="Create a new planner" aria-label="Create a new planner" onClick={() => setDialog('new')}>
            <Plus size={15} />
          </button>
        </div>
        <nav aria-label="Planners">
          {ws.projects.map((project) => {
            const waiting = conflictsOf(project).length
            const working = readingOf(project).length
            const ready = readyOf(project).length
            return (
              <button
                className={'project ' + (project.id === p?.id ? 'chosen' : '')}
                key={project.id}
                aria-current={project.id === p?.id ? 'page' : undefined}
                onClick={() => {
                  close()
                  setWs((old) => ({ ...old, active: project.id }))
                }}
              >
                <Folder size={16} />
                <span>{project.name}</span>
                {working > 0 ? <i className="dot blue pulse" aria-hidden="true" /> : ready > 0 && <i className="dot green" title={ready + ' ready for review'} aria-hidden="true" />}
                {waiting > 0 && (
                  <b className="navcount" title={waiting + ' asking you'} aria-hidden="true">
                    {waiting}
                  </b>
                )}
              </button>
            )
          })}
        </nav>
        <div className="sidefoot">
          <ConnectionPanel
            connections={ws.connections}
            activeId={ws.activeConnection}
            providers={providers}
            refreshing={refreshingProviders}
            error={p ? liveError[p.id] : undefined}
            onSelect={(id) => setWs((old) => ({ ...old, activeConnection: id }))}
            onModelChange={(id, model) =>
              setWs((old) => ({ ...old, connections: old.connections.map((c) => (c.id === id ? { ...c, model } : c)) }))
            }
            onRefresh={() => refreshProviders(true)}
            onManage={() => setDialog('connections')}
          />
        </div>
      </aside>

      <main>
        <div className="dragstrip drag" aria-hidden="true" />
        {!p ? (
          <div className="welcome">
            <div className="welcomecard">
              <h1>Create a new planner</h1>
              <PlannerForm bridge={agent} projects={ws.projects} onAdd={addPlanner} />
            </div>
          </div>
        ) : inSetup ? (
          <PlannerSetup key={p.id} project={p} update={update} />
        ) : (
          <>
            <div className="body" key={p.id}>
              <Canvas
                p={p}
                here={hereId}
                focusRequest={focusRequest}
                onNavigate={navigate}
                onAsk={(text, at) => update((project) => ask(project, text, at, Date.now()).p)}
                onAccept={(ids) => update((project) => accept(project, ids))}
              />
            </div>
            <footer className="composearea">
              <div className="composewrap">
                {saveError && <div className="receipt">Local saving is unavailable</div>}
                {conflict && (
                  <div className="conflictbar" role="status" aria-label="Conflict question">
                    <span>
                      <Scale size={13} />
                      {conflict.turn!.conflict!.question}
                    </span>
                    <div className="inlineopts">
                      {conflict.turn!.conflict!.options.map((o) => (
                        <button key={o} className="mini" onClick={() => answerOption(conflict, o)}>
                          {o}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <div className="composer">
                  <textarea
                    aria-label={'Message ' + p.name}
                    ref={input}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    placeholder="Message…"
                    rows={1}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        send()
                      }
                    }}
                  />
                  <button className="send" title="Send" aria-label="Send" disabled={!draft.trim()} onClick={send}>
                    <ArrowUp size={17} />
                  </button>
                </div>
              </div>
            </footer>
          </>
        )}
      </main>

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
        aria-label={dialog === 'new' ? 'Create a new planner' : 'Connections'}
      >
        {dialog && (
          <>
            <div className="modalhead">
              <span>{dialog === 'new' ? 'Create a new planner' : 'Connections'}</span>
              <button className="iconbtn" aria-label="Close" onClick={close}>
                <X size={17} />
              </button>
            </div>
            {dialog === 'new' ? (
              <PlannerForm bridge={agent} projects={ws.projects} onAdd={addPlanner} />
            ) : (
              <ConnectionsModal
                connections={ws.connections}
                activeId={ws.activeConnection}
                providers={providers}
                refreshing={refreshingProviders}
                onSelect={(id) => setWs((old) => ({ ...old, activeConnection: id }))}
                onAdd={(conn) => setWs((old) => ({ ...old, connections: [...old.connections, conn], activeConnection: conn.id }))}
                onRemove={(id) =>
                  setWs((old) => {
                    const next = old.connections.filter((c) => c.id !== id)
                    if (!next.length) return old
                    const activeConnection = old.activeConnection === id ? next[0].id : old.activeConnection
                    return { ...old, connections: next, activeConnection }
                  })
                }
                onRefresh={() => refreshProviders(true)}
              />
            )}
          </>
        )}
      </dialog>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
