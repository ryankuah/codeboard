// Making and changing nodes by hand, without the planner.
import { useEffect, useRef, useState } from 'react'
import { Trash2, X } from 'lucide-react'
import type { Area } from './model'
import type { PlanEdit, PlanFile } from './planfs'
import { readmeOf } from './planfs'
import { createNode, deleteNode, linkNode, saveNode } from './edit'

export type Editing =
  | { kind: 'new' }
  | { kind: 'link'; from: string; relation: string; open?: string[] }
  | { kind: 'relation'; from: string; open?: (relation: string) => string[] }
  | { kind: 'text'; id: string }

type Props = {
  editing: Editing
  areas: Area[]
  read: () => Promise<PlanFile[]>
  save: (changes: PlanEdit[], message: string) => Promise<void>
  /** After saving: the node to select and the sections to open so it shows. */
  onDone: (result?: { id?: string; open?: string[] }) => void
}

export function NodeEditor({ editing, areas, read, save, onDone }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState('')
  const [relation, setRelation] = useState('')
  const [line, setLine] = useState('')
  const [description, setDescription] = useState('')
  const [note, setNote] = useState('')
  const [text, setText] = useState<string>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [deleting, setDeleting] = useState(false)
  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    if (editing.kind !== 'text') return
    void read().then(files => setText(files.find(f => f.path === readmeOf(editing.id))?.text ?? ''), e => setError(String(e)))
  }, [])
  const titleOf = (id: string) => areas.find(a => a.id === id)?.name ?? id
  const known = areas.find(a => a.name.toLowerCase() === name.trim().toLowerCase())
  const heading = editing.kind === 'new' ? 'New node'
    : editing.kind === 'link' ? `Add to ${editing.relation} on ${titleOf(editing.from)}`
    : editing.kind === 'relation' ? `New relationship on ${titleOf(editing.from)}`
    : `Edit ${titleOf(editing.id)}`

  async function run(work: (files: PlanFile[]) => { changes: PlanEdit[]; message: string; result?: { id?: string; open?: string[] } }) {
    setBusy(true)
    setError('')
    try {
      const { changes, message, result } = work(await read())
      if (changes.length) await save(changes, message)
      onDone(result)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }
  function submit() {
    if (editing.kind === 'new') {
      if (!name.trim()) return
      void run(files => { const r = createNode(files, name, description); return { changes: r.changes, message: 'Add ' + name.trim(), result: { id: r.id } } })
    } else if (editing.kind === 'link') {
      if (!name.trim()) return
      void run(files => {
        const r = linkNode(files, editing.from, editing.relation, name, { description, note })
        return { changes: r.changes, message: `Link ${name.trim()} under ${editing.relation}`, result: { id: r.id, open: editing.open } }
      })
    } else if (editing.kind === 'relation') {
      if (!relation.trim() || !name.trim()) return
      void run(files => {
        const r = linkNode(files, editing.from, relation, name, { description, note, line })
        return { changes: r.changes, message: `Add ${relation.trim()} to ${titleOf(editing.from)}`, result: { id: r.id, open: editing.open?.(relation.trim()) } }
      })
    } else if (text !== undefined) {
      if (!/^\s*#\s+\S/.test(text)) { setError('Start the node with a # title.'); return }
      void run(files => ({ changes: saveNode(files, editing.id, text), message: 'Edit ' + titleOf(editing.id), result: { id: editing.id } }))
    }
  }
  const nodeField = <label>{editing.kind === 'relation' ? 'First node' : 'Node'}
    <input autoFocus={editing.kind !== 'relation'} list="node-titles" value={name} maxLength={80} placeholder="A new or existing node" onChange={e => setName(e.target.value)} />
    {editing.kind !== 'new' && known && <small>Links the existing node {known.name}.</small>}
  </label>
  return <dialog ref={dialog} className="modal node-editor" aria-label={heading} onClose={() => onDone()}>
    <form onSubmit={e => { e.preventDefault(); submit() }}>
      <div className="modalhead"><span>{heading}</span>
        <button type="button" className="iconbtn" aria-label="Close" onClick={() => dialog.current?.close()}><X size={17} /></button></div>
      <div className="editor-fields">
        {editing.kind === 'relation' && <>
          <label>Relationship
            <input autoFocus list="node-titles" value={relation} maxLength={80} placeholder="A category, such as Story arcs" onChange={e => setRelation(e.target.value)} />
            <small>Name what the linked nodes are, not a verb.</small></label>
          <label>What it means here<input value={line} maxLength={200} placeholder="Optional" onChange={e => setLine(e.target.value)} /></label>
        </>}
        {editing.kind === 'text' ? <label>Markdown
          <textarea className="editor-text" aria-label="Node file" value={text ?? ''} disabled={text === undefined} spellCheck={false}
            onChange={e => setText(e.target.value)} rows={18} />
          <small>Each ## heading other than Notes is a relationship. List its nodes as - [[Title]] — note.</small></label> : <>
          {nodeField}
          {!(editing.kind !== 'new' && known) && <label>Description<input value={description} maxLength={300} placeholder="Optional" onChange={e => setDescription(e.target.value)} /></label>}
          {editing.kind !== 'new' && <label>Link note<input value={note} maxLength={200} placeholder="Optional, such as “added to your items”" onChange={e => setNote(e.target.value)} /></label>}
        </>}
        <datalist id="node-titles">{areas.map(a => <option key={a.id} value={a.name} />)}</datalist>
        {error && <p className="editor-error" role="alert">{error}</p>}
      </div>
      <div className="editor-actions">
        {editing.kind === 'text' && (deleting
          ? <button type="button" className="action danger" disabled={busy} onClick={() => void run(files => ({ changes: deleteNode(files, editing.id), message: 'Remove ' + titleOf(editing.id) }))}>Delete {titleOf(editing.id)} and its links</button>
          : <button type="button" className="action secondary" onClick={() => setDeleting(true)}><Trash2 size={14} />Delete node</button>)}
        <span />
        <button type="button" className="action secondary" onClick={() => dialog.current?.close()}>Cancel</button>
        <button className="action" disabled={busy || (editing.kind === 'text' ? text === undefined : !name.trim() || (editing.kind === 'relation' && !relation.trim()))}>
          {editing.kind === 'text' ? 'Save' : editing.kind === 'new' ? 'Create node' : known ? 'Link node' : 'Add node'}</button>
      </div>
    </form>
  </dialog>
}
