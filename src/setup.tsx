import React, { useState } from 'react'
import { ChevronLeft, ChevronRight, FolderOpen, GitBranch, Plus, X } from 'lucide-react'
import type { Bridge } from './live'
import type { Project } from './model'
import { buildReviewedMap, childDescription, decideSplit, discussSplit, nextBranch, reviseSplit, validNames } from './guided'
import type { GuidedSetup } from './guided'
import { beginPlanner, remap } from './live'

function folderName(p: string): string {
  const parts = p.replace(/[\\/]+$/u, '').split(/[\\/]/u).filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

function titleFrom(name: string, folder: string, about: string): string {
  if (name.trim()) return name.trim().slice(0, 64)
  const dir = folderName(folder)
  if (dir) return dir.slice(0, 64)
  return about.split(/[.!?\n]/u).find((s) => s.trim())?.trim().split(/\s+/u).slice(0, 8).join(' ').slice(0, 64) || 'New planner'
}

export function PlannerForm({ bridge, projects, onAdd }: { bridge?: Bridge; projects: Project[]; onAdd: (project: Project) => void }) {
  const [folder, setFolder] = useState('')
  const [name, setName] = useState('')
  const [about, setAbout] = useState('')
  const [picking, setPicking] = useState(false)
  const [error, setError] = useState('')

  async function chooseFolder() {
    if (!bridge || picking) return
    setPicking(true)
    setError('')
    try {
      const res = await bridge.pickFolder()
      if (res.folder) {
        setFolder(res.folder)
        if (!name.trim()) setName(folderName(res.folder))
      }
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setPicking(false)
    }
  }

  function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!bridge) return
    const description = about.trim()
    const root = folder.trim()
    if (!description && !root) return
    const title = titleFrom(name, root, description)
    onAdd(beginPlanner({ title, root: root || undefined, about: description || `Plan for ${title}` }, projects.length % 3))
  }

  return (
    <form className="projectsetup" onSubmit={submit}>
      <div>
        <label htmlFor="planner-folder">Folder</label>
        <div className="folderrow">
          <input
            id="planner-folder"
            className="mono"
            value={folder}
            placeholder="Select a folder (optional)"
            onChange={(e) => setFolder(e.target.value)}
          />
          {folder && (
            <button type="button" className="iconbtn" aria-label="Clear folder" onClick={() => setFolder('')}>
              <X size={14} />
            </button>
          )}
          <button type="button" className="action secondary folderbtn" disabled={!bridge || picking} onClick={chooseFolder}>
            <FolderOpen size={14} />
            {picking ? 'Choosing…' : 'Choose folder'}
          </button>
        </div>
      </div>

      <div>
        <label htmlFor="planner-name">Planner name</label>
        <input id="planner-name" value={name} placeholder="Optional (derived from folder or notes)" onChange={(e) => setName(e.target.value)} />
      </div>

      <div>
        <label htmlFor="planner-about">What are you planning?</label>
        <textarea
          id="planner-about"
          rows={3}
          value={about}
          placeholder="Describe the project or goals…"
          onChange={(e) => setAbout(e.target.value)}
        />
      </div>

      {!bridge && <p role="alert">Open the desktop app to run local agents.</p>}
      {error && (
        <p className="warnline" role="alert">
          {error}
        </p>
      )}
      <button className="action" disabled={!bridge || (!about.trim() && !folder.trim())}>
        Create planner <Plus size={14} />
      </button>
    </form>
  )
}

type SetupProps = { project: Project; update: (fn: (p: Project) => Project) => void }
type PreviewChild = { name: string; description?: string; id?: string }

function TreePreview({ guide, proposed }: { guide: GuidedSetup; proposed?: PreviewChild[] }) {
  const current = nextBranch(guide)
  const [reviewId, setReviewId] = useState(guide.nodes[0].id)
  const [page, setPage] = useState(0)
  const branch = current ?? guide.nodes.find((n) => n.id === reviewId) ?? guide.nodes[0]
  const parents = []
  let parentId = branch.parent
  while (parentId) {
    const parent = guide.nodes.find((n) => n.id === parentId)
    if (!parent) break
    parents.unshift(parent)
    parentId = parent.parent
  }
  const children: PreviewChild[] = proposed ?? guide.nodes.filter((n) => n.parent === branch.id)
  const limit = current ? 3 : Math.max(children.length, 1)
  const lastPage = Math.max(0, Math.ceil(children.length / limit) - 1)
  const first = Math.min(page, lastPage) * limit
  const description = branch.parent ? branch.description : guide.about
  function browse(id: string) {
    setReviewId(id)
    setPage(0)
  }
  return (
    <section className="drafttree" aria-label="Tree preview">
      {parents.length > 0 && (
        <nav className="draftpath" aria-label="Preview path">
          {parents.map((p) => (
            <span key={p.id}>
              {current ? p.name : <button onClick={() => browse(p.id)}>{p.name}</button>} <ChevronRight size={12} />
            </span>
          ))}
        </nav>
      )}
      <div className="draftheading">
        <GitBranch size={16} />
        <strong>{branch.name}</strong>
      </div>
      {description && <p className="draftdescription">{description}</p>}
      {children.length > 0 && (
        <ul className="draftchildren">
          {children.slice(first, first + limit).map((child, i) => {
            const content = (
              <>
                <strong>{child.name}</strong>
                {child.description && <span>{child.description}</span>}
              </>
            )
            const canOpen = !current && child.id && guide.nodes.some((n) => n.parent === child.id)
            return (
              <li key={first + i}>
                {canOpen ? (
                  <button onClick={() => browse(child.id!)}>
                    {content}
                    <ChevronRight size={14} />
                  </button>
                ) : (
                  <div>{content}</div>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {lastPage > 0 && (
        <div className="draftpages">
          <button className="iconbtn" aria-label="Previous branches" disabled={!first} onClick={() => setPage(first / limit - 1)}>
            <ChevronLeft size={15} />
          </button>
          <span aria-live="polite">
            {first + 1}–{Math.min(first + limit, children.length)} of {children.length}
          </span>
          <button className="iconbtn" aria-label="Next branches" disabled={first / limit === lastPage} onClick={() => setPage(first / limit + 1)}>
            <ChevronRight size={15} />
          </button>
        </div>
      )}
    </section>
  )
}

function GuidedReview({ project, update }: SetupProps) {
  const live = project.live!
  const g = live.setup!.guide
  const current = nextBranch(g)
  const ready = live.map === 'choosing'
  const options = g.choices ?? []
  const selected = g.editor?.selected ?? 0
  const edit = g.editor?.children
  const feedback = g.editor?.feedback ?? ''
  function editDraft(fields: NonNullable<GuidedSetup['editor']>) {
    update((p) => {
      const guide = p.live?.setup?.guide
      if (!guide || !current || nextBranch(guide)?.id !== current.id || p.live?.map !== 'choosing') return p
      return { ...p, live: { ...p.live, setup: { ...p.live.setup!, guide: { ...guide, editor: { ...guide.editor, ...fields } } } } }
    })
  }
  const names = edit === undefined ? (options[selected]?.children ?? []) : edit.split('\n').map((s) => s.trim()).filter(Boolean)
  const reviewing = ready && !!current && !g.question
  return (
    <section className="guidedsetup" aria-label="Planner setup">
      <div className="guidedcontrols projectsetup">
        {live.map === 'failed' ? (
          <>
            <h2>Setup paused</h2>
            <p role="alert">{g.error}</p>
            <button className="action" onClick={() => update(remap)}>
              Retry this step
            </button>
          </>
        ) : !ready ? (
          <h2 role="status">
            {g.writing
              ? 'Building your map…'
              : current?.parent
                ? `Reading about ${current.name}…`
                : live.setup!.kind === 'repo'
                  ? 'Reading the folder…'
                  : 'Planning the first split…'}
          </h2>
        ) : !current ? (
          <>
            <h2>Review your tree</h2>
            <p>
              {g.nodes.length} {g.nodes.length === 1 ? 'node' : 'nodes'} in the planner map.
            </p>
            <TreePreview guide={g} />
            <button className="action" onClick={() => update(buildReviewedMap)}>
              Build this map
            </button>
          </>
        ) : (
          <>
            <h2>{g.question || (current.parent ? `How should ${current.name} split?` : 'Choose the first split')}</h2>
            {g.explanation && <p>{g.explanation}</p>}
            {reviewing && (
              <>
                {options.length > 0 && (
                  <div className="splitoptions" role="group" aria-label="Suggested splits">
                    {options.map((o, index) => (
                      <button
                        type="button"
                        key={index}
                        aria-pressed={selected === index && edit === undefined}
                        onClick={() => editDraft({ selected: index, children: undefined })}
                      >
                        {o.label}
                      </button>
                    ))}
                  </div>
                )}
                <TreePreview key={selected} guide={g} proposed={names.map((n) => ({ name: n, description: childDescription(options[selected], n) }))} />
                <details className="splitfeedback">
                  <summary>Edit child nodes</summary>
                  <label htmlFor="split-children">Child nodes, one per line</label>
                  <textarea
                    id="split-children"
                    rows={Math.max(2, Math.min(6, names.length))}
                    value={edit ?? names.join('\n')}
                    onChange={(e) => editDraft({ children: e.target.value })}
                  />
                </details>
                {!validNames(names) && <p role="alert">Give each child a distinct name.</p>}
                <div className="draweractions">
                  <button className="action" disabled={!names.length || !validNames(names)} onClick={() => update((p) => decideSplit(p, current.id, names))}>
                    Use this split
                  </button>
                  <button className="action secondary" onClick={() => update((p) => decideSplit(p, current.id, []))}>
                    Keep as leaf
                  </button>
                </div>
              </>
            )}
            {g.question ? (
              <>
                <label htmlFor="split-feedback">Your answer</label>
                <textarea id="split-feedback" value={feedback} onChange={(e) => editDraft({ feedback: e.target.value })} />
                <button className="action" disabled={!feedback.trim()} onClick={() => update((p) => discussSplit(p, feedback))}>
                  Continue
                </button>
              </>
            ) : (
              <details className="splitfeedback">
                <summary>Discuss other ways to split</summary>
                <label htmlFor="split-feedback">What would you change?</label>
                <textarea id="split-feedback" rows={2} value={feedback} onChange={(e) => editDraft({ feedback: e.target.value })} />
                <button className="action secondary" disabled={!feedback.trim()} onClick={() => update((p) => discussSplit(p, feedback))}>
                  Ask the agent
                </button>
              </details>
            )}
          </>
        )}
        {ready && g.reviewed.length > 0 && (
          <button className="linkish" onClick={() => update(reviseSplit)}>
            Back one decision
          </button>
        )}
      </div>
    </section>
  )
}

export function PlannerSetup({ project, update }: SetupProps) {
  const live = project.live!
  return <GuidedReview key={`${project.id}:${live.map}:${live.mapRun}:${live.setup!.guide.reviewed.length}`} project={project} update={update} />
}
