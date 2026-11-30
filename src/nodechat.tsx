import React, { useEffect, useRef, useState } from 'react'
import { AlertTriangle, ArrowUpRight, Check, ChevronRight, FilePenLine, ListChecks, Loader, MessageSquare, PanelRightClose, Plus, Trash2 } from 'lucide-react'
import type { Area, FeedItem, PlanTree } from './model'
import type { Decision } from './review'
import { NodeText } from './text'
import { unresolved } from './review'
import { treeOfNode } from './trees'

type Props = {
  project: string; trees: PlanTree[]; turns: FeedItem[]; areas: Area[]; isBusy: (id: string) => boolean; children: React.ReactNode
  onResume?: () => void
  onClose: () => void
  onVisit: (item: FeedItem, node: string, preview: boolean) => void
  onAnswer: (item: FeedItem, index: number, answer: string) => void
  onLegacyAnswer: (item: FeedItem, answer: string) => void
  onAction: (item: FeedItem, action: 'apply' | 'revise' | 'discard') => void
}

function ConflictRow({ conflict, name, locked, onVisit, onAnswer }: {
  conflict: Decision; name: string; locked: boolean; onVisit: () => void; onAnswer: (value: string) => void
}) {
  const [custom, setCustom] = useState('')
  return <section className="decision-row" aria-label={'Conflict with ' + name}>
    <button className="decision-source" onClick={onVisit}><AlertTriangle size={13} />{name}<ArrowUpRight size={13} /></button>
    <p><NodeText text={conflict.question} /></p>
    <div className="decision-options">{conflict.options.map(option =>
      <button key={option} disabled={locked} aria-pressed={conflict.answer === option} onClick={() => onAnswer(option)}>
        {conflict.answer === option && <Check size={12} />}{option}
      </button>)}</div>
    {!!conflict.answer && !conflict.options.includes(conflict.answer) && <p className="custom-answer"><Check size={12} /> {conflict.answer}</p>}
    {!locked && <form className="decision-custom" onSubmit={e => { e.preventDefault(); if (custom.trim()) { onAnswer(custom.trim()); setCustom('') } }}>
      <input aria-label={'Custom resolution for ' + name} placeholder="Another resolution…" value={custom} onChange={e => setCustom(e.target.value)} />
      <button disabled={!custom.trim()} aria-label={'Use custom resolution for ' + name}><Check size={14} /></button>
    </form>}
  </section>
}

export function TreeChat({ project, trees, turns, areas, isBusy, children, onClose, onResume, onVisit, onAnswer, onLegacyAnswer, onAction }: Props) {
  const conversation = useRef<HTMLDivElement>(null)
  const answers = turns.filter(f => f.turn?.kind === 'answer')
  useEffect(() => {
    if (conversation.current) conversation.current.scrollTop = conversation.current.scrollHeight
  }, [answers.length])
  const names = new Map(areas.map(a => [a.id, a.name]))
  const treeName = (id: string) => trees.length > 1 && treeOfNode(id) !== id ? trees.find(t => t.id === treeOfNode(id))?.name : undefined
  const pending = turns.filter(f => f.pending !== undefined)
  const current: FeedItem[] = []
  const history: FeedItem[] = []
  for (const f of turns) {
    if (f.pending !== undefined || f.turn?.kind === 'answer' || (f.applies && f.text === 'Changes applied.')) continue
    const status = f.turn?.review?.status
    const open = status === 'ready' || status === 'stale' || (f.turn?.conflict && !f.turn.conflict.answered)
    const update = !f.applies && !status && !f.turn?.conflict && !f.redirectedTo && (!f.turn || f.turn.kind === 'work')
    if (open || update) current.push(f)
    else history.push(f)
  }
  function reviewItem(f: FeedItem) {
    const busy = isBusy(f.id)
    const predecessor = turns.find(t => t.id === f.continuation?.target)
    const review = f.turn?.review
    const legacy = f.turn?.conflict
    const editable = !!review && ['ready', 'stale'].includes(review.status)
    return <section className="review-request" key={f.id} aria-label={f.message}>
      <h3 className="request-title">{f.message}</h3>
      {predecessor && <small className="thread-origin">Follow-up to “{predecessor.message}”</small>}
      {!review && <p className="review-summary"><NodeText text={f.text} /></p>}
      {review && <>
        {review.status === 'stale' && <p className="review-summary">The tree changed. Refresh this proposal to check it again.</p>}
        <details className="breakdown"><summary>Request details</summary><p className="review-summary"><NodeText text={f.text} /></p>
          {!!review.steps.length && <ol>{review.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>}
        </details>
        {!!review.edits.length && <div className="review-group"><h4>{review.status === 'applied' ? 'Applied changes' : 'Suggestions'} <span>{review.edits.length}</span></h4>
          {review.edits.map(edit => {
            const Icon = edit.kind === 'Add' ? Plus : edit.kind === 'Remove' ? Trash2 : FilePenLine
            const preview = editable || !names.has(edit.node)
            return <button key={edit.node} className="edit-row" title={edit.node}
              aria-label={edit.kind + ' ' + edit.name} onClick={() => onVisit(f, edit.node, preview)}>
              <Icon size={14} /><span><small>{edit.kind}</small><strong>{edit.name}</strong>{treeName(edit.node) && <em>{treeName(edit.node)}</em>}{edit.detail && <span className="edit-detail">{edit.detail}</span>}</span><ChevronRight size={14} />
            </button>
          })}
        </div>}
        {!!review.conflicts.length && <div className="review-group"><h4>Conflicts <span>{review.conflicts.length}</span></h4>
          {review.conflicts.map((c, i) => <ConflictRow key={i} conflict={c} name={names.get(c.node) ?? c.node}
            locked={!editable || busy} onVisit={() => onVisit(f, c.node, false)} onAnswer={answer => onAnswer(f, i, answer)} />)}
        </div>}
        {editable ? <div className="review-actions">
          <button className="action" disabled={busy || !!unresolved(review)}
            onClick={() => onAction(f, review.conflicts.length || review.status === 'stale' ? 'revise' : 'apply')}>
            {review.status === 'stale' ? 'Refresh proposal' : review.conflicts.length ? 'Update proposal' : 'Apply changes'}
          </button>
          <button className="discard" disabled={busy} onClick={() => onAction(f, 'discard')}>Discard</button>
          {!!unresolved(review) && <small>{unresolved(review)} unresolved</small>}
        </div> : <p className="review-state">{review.status === 'applied' && <Check size={13} />}{review.status === 'applied' ? 'Applied' : review.status === 'discarded' ? 'Discarded' : 'Revised'}</p>}
      </>}
      {legacy && <ConflictRow conflict={{ ...legacy, node: f.turn?.node ?? '.', answer: legacy.answered }} name={names.get(f.turn?.node ?? '.') ?? project}
        locked={!!legacy.answered || busy} onVisit={() => onVisit(f, f.turn?.node ?? '.', false)} onAnswer={s => onLegacyAnswer(f, s)} />}
      {!!f.turn?.changes.length && <ul className="ncchanges">{f.turn.changes.map((c,i) => <li key={i}>{c}</li>)}</ul>}
    </section>
  }
  return <div id="planner-sidebar" className="planner-panels">
    <aside className="planner-panel review-panel" aria-label="Suggestions and conflicts">
      <header className="planner-heading"><ListChecks size={17} /><div><h2>Suggestions &amp; conflicts</h2><span>{project}</span></div>
        <button className="iconbtn" title="Collapse planner" aria-label="Collapse planner" onClick={onClose}><PanelRightClose size={17} /></button>
      </header>
      {!!pending.length && <div className="planner-activity" role="status" aria-label="Planner activity">
        {pending.map(f => {
          const paused = onResume && !f.applies && !f.relationship && f.leadRun === undefined
          const queued = f.continuation?.kind === 'queue' && f.leadRun === undefined
          const label = paused ? 'Paused' : queued ? 'Queued' : 'Working…'
          return <div className="activity-row" key={f.id} title={f.text}>
            {paused || queued ? <span className="activity-dot" /> : <Loader size={13} className="spin" />}
            <strong>{label}</strong><span>{f.message}</span>
          </div>
        })}
        {onResume && <button className="action" onClick={onResume}>Resume planning</button>}
      </div>}
      <div className="review-scroll">
        {!current.length && !pending.length && <p className="review-empty">No suggestions or conflicts to review.</p>}
        {current.reverse().map(reviewItem)}
        {!!history.length && <details className="review-history">
          <summary>Earlier activity <span>{history.length}</span></summary>
          {history.reverse().map(reviewItem)}
        </details>}
      </div>
    </aside>
    <aside className="planner-panel chat-panel" aria-label="Planner chat">
      <header className="planner-heading"><MessageSquare size={16} /><h2>Chat</h2></header>
      {!!answers.length && <div className="chat-scroll" ref={conversation} role="log" aria-label="Questions and answers">
        {answers.map(f => <div className="exchange" key={f.id}>
          <p className="ncyou">{f.message}</p><p className="nclead"><NodeText text={f.text} /></p>
        </div>)}
      </div>}
      <div className="chat-input">{children}</div>
    </aside>
  </div>
}
