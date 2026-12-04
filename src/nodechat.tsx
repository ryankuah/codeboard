import React, { useEffect, useRef, useState } from 'react'
import { AlertTriangle, ArrowUpRight, Check, ChevronRight, ListChecks, Loader, MessageSquare, PanelRightClose, Sparkles } from 'lucide-react'
import type { Area, FeedItem } from './model'
import type { Decision } from './review'
import { NodeText } from './text'
import { unresolved } from './review'
import { pendingEdits } from './suggest'

type Props = {
  project: string; turns: FeedItem[]; areas: Area[]; isBusy: (id: string) => boolean; children: React.ReactNode
  onResume?: () => void
  onClose: () => void
  onVisit: (node: string) => void
  /** Open the way to a request's suggestions on the board and fit them on screen. */
  onShow: (item: FeedItem) => void
  onAnswer: (item: FeedItem, index: number, answer: string) => void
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

export function PlannerChat({ project, turns, areas, isBusy, children, onClose, onResume, onVisit, onShow, onAnswer, onAction }: Props) {
  const conversation = useRef<HTMLDivElement>(null)
  const answers = turns.filter(f => f.turn?.kind === 'answer')
  useEffect(() => {
    if (conversation.current) conversation.current.scrollTop = conversation.current.scrollHeight
  }, [answers.length])
  const names = new Map(areas.map(a => [a.id, a.name]))
  const pending = turns.filter(f => f.pending !== undefined)
  const current: FeedItem[] = []
  const history: FeedItem[] = []
  for (const f of turns) {
    if (f.pending !== undefined || f.turn?.kind === 'answer' || (f.applies && f.text === 'Changes applied.')) continue
    const status = f.turn?.review?.status
    const open = status === 'ready' || status === 'stale'
    const update = !f.applies && !status && !f.redirectedTo && (!f.turn || f.turn.kind === 'work')
    if (open || update) current.push(f)
    else history.push(f)
  }
  function reviewItem(f: FeedItem) {
    const busy = isBusy(f.id)
    // Once the proposal is being updated, its answered conflicts have done their job.
    const updating = busy && turns.some(t => t.pending !== undefined && (t.revises === f.id || t.continuation?.target === f.id))
    const predecessor = turns.find(t => t.id === f.continuation?.target)
    const review = f.turn?.review
    const editable = !!review && ['ready', 'stale'].includes(review.status)
    const pending = review ? pendingEdits(review) : []
    return <section className="review-request" key={f.id} aria-label={f.message}>
      <h3 className="request-title">{f.message}</h3>
      {predecessor && <small className="thread-origin">Follow-up to “{predecessor.message}”</small>}
      {!review && <p className="review-summary"><NodeText text={f.text} /></p>}
      {review && <>
        {review.status === 'stale' && <p className="review-summary">The plan changed. Refresh this proposal to check it again.</p>}
        <details className="breakdown"><summary>Request details</summary><p className="review-summary"><NodeText text={f.text} /></p>
          {!!review.steps.length && <ol>{review.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>}
        </details>
        {review.status === 'ready' && !!pending.length && <button className="board-link" onClick={() => onShow(f)}>
          <Sparkles size={14} /><span>{pending.length === 1 ? '1 suggestion' : pending.length + ' suggestions'} on the board</span><ChevronRight size={14} />
        </button>}
        {!editable && !!review.edits.length && <details className="breakdown"><summary>Changes {review.edits.length}</summary>
          {review.edits.map(edit => {
            const outcome = edit.state === 'accepted' ? 'Accepted' : edit.state === 'rejected' ? 'Rejected' : edit.kind
            return <button key={edit.path} className="edit-row" title={edit.node}
            aria-label={outcome + ' ' + edit.name} onClick={() => onVisit(edit.node)}>
            <span><small>{outcome}</small><strong>{edit.name}</strong>
              {edit.detail && <span className="edit-detail">{edit.detail}</span>}</span><ChevronRight size={14} />
            </button>
          })}
        </details>}
        {updating ? <p className="review-updating" role="status"><Loader size={13} className="spin" />
          {review.conflicts.length ? 'Updating the proposal with your answers…' : 'Updating the proposal…'}</p>
        : !!review.conflicts.length && (editable
          ? <div className="review-group"><h4>Conflicts <span>{review.conflicts.length}</span></h4>
            {review.conflicts.map((c, i) => <ConflictRow key={i} conflict={c} name={names.get(c.node) ?? c.node}
              locked={busy} onVisit={() => onVisit(c.node)} onAnswer={answer => onAnswer(f, i, answer)} />)}
          </div>
          : <details className="breakdown"><summary>Conflicts {review.conflicts.length}</summary>
            {review.conflicts.map((c, i) => <ConflictRow key={i} conflict={c} name={names.get(c.node) ?? c.node}
              locked onVisit={() => onVisit(c.node)} onAnswer={() => undefined} />)}
          </details>)}
        {editable ? !updating && <div className="review-actions">
          {(review.conflicts.length > 0 || review.status === 'stale' || pending.length > 0) && <button className="action" disabled={busy || !!unresolved(review)}
            onClick={() => onAction(f, review.conflicts.length || review.status === 'stale' ? 'revise' : 'apply')}>
            {review.status === 'stale' ? 'Refresh proposal' : review.conflicts.length ? 'Update proposal' : 'Accept all'}
          </button>}
          <button className="discard" disabled={busy} onClick={() => onAction(f, 'discard')}>{pending.length ? 'Reject all' : 'Discard'}</button>
          {!!unresolved(review) && <small>{unresolved(review)} unresolved</small>}
        </div> : <p className="review-state">{review.status === 'applied' && <Check size={13} />}{review.status === 'applied' ? 'Applied' : review.status === 'discarded' ? 'Discarded' : 'Revised'}</p>}
      </>}
    </section>
  }
  return <div id="planner-sidebar" className="planner-panels">
    <aside className="planner-panel review-panel" aria-label="Suggestions and conflicts">
      <header className="planner-heading"><ListChecks size={17} /><div><h2>Suggestions &amp; conflicts</h2><span>{project}</span></div>
        <button className="iconbtn" title="Collapse planner" aria-label="Collapse planner" onClick={onClose}><PanelRightClose size={17} /></button>
      </header>
      {!!pending.length && <div className="planner-activity" role="status" aria-label="Planner activity">
        {pending.map(f => {
          const paused = onResume && !f.applies && f.leadRun === undefined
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
