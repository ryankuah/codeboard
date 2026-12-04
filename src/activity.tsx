// The planner's activity, floating over the top left of the board. Collapsed it shows the requests being worked on;
// expanded it lists every request with its answer, suggestions and conflicts. Selecting one marks what it changed.
import { useState } from 'react'
import { AlertTriangle, ArrowUpRight, Check, ChevronDown, ChevronRight, ChevronUp, Loader, MessageSquare } from 'lucide-react'
import type { Area, FeedItem } from './model'
import type { Decision } from './review'
import { NodeText } from './text'
import { unresolved } from './review'
import { pendingEdits } from './suggest'

type Props = {
  project: string
  /** The planner's turns, oldest first. */
  turns: FeedItem[]
  areas: Area[]
  isBusy: (id: string) => boolean
  expanded: boolean
  onExpand: (open: boolean) => void
  /** The request whose changes are marked on the board. */
  highlighted?: string
  onHighlight: (item?: FeedItem) => void
  onResume?: () => void
  onVisit: (node: string) => void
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

/** Requests shown in the list. Accepting a suggestion runs as its own request, which only shows while it works. */
const listed = (f: FeedItem) => f.pending !== undefined || !f.applies

function stateOf(f: FeedItem, paused: boolean): string {
  if (f.pending !== undefined) {
    if (paused && !f.applies && f.leadRun === undefined) return 'Paused'
    if (f.continuation?.kind === 'queue' && f.leadRun === undefined) return 'Queued'
    return f.applies ? 'Applying…' : 'Working…'
  }
  if (f.redirectedTo) return 'Replaced'
  if (f.turn?.kind === 'answer') return 'Answered'
  const review = f.turn?.review
  if (!review) return f.turn ? 'No changes' : ''
  if (review.status === 'ready') return review.conflicts.length ? 'Needs a decision' : 'Ready to review'
  return { stale: 'Out of date', applied: 'Applied', discarded: 'Discarded', superseded: 'Revised' }[review.status]
}

export function Activity({ project, turns, areas, isBusy, expanded, onExpand, highlighted, onHighlight, onResume, onVisit, onAnswer, onAction }: Props) {
  const names = new Map(areas.map(a => [a.id, a.name]))
  const working = turns.filter(f => f.pending !== undefined)
  const open = turns.filter(f => f.pending === undefined && ['ready', 'stale'].includes(f.turn?.review?.status ?? ''))
  const decisions = open.filter(f => f.turn!.review!.conflicts.length).length
  const requests = turns.filter(listed).reverse()
  // Working and open requests come first, then the rest, newest first.
  const ordered = [...requests.filter(f => f.pending !== undefined), ...requests.filter(f => open.includes(f)),
    ...requests.filter(f => f.pending === undefined && !open.includes(f))]
  const targetOf = (f: FeedItem) => {
    // The card it was asked from. An answer may name the node it ended up being about.
    const node = f.here ?? f.turn?.node
    return node && names.has(node) ? names.get(node)! : 'Whole board'
  }

  function request(f: FeedItem) {
    const busy = isBusy(f.id)
    const updating = busy && turns.some(t => t.pending !== undefined && (t.revises === f.id || t.continuation?.target === f.id))
    const predecessor = turns.find(t => t.id === f.continuation?.target)
    const review = f.turn?.review
    const editable = !!review && ['ready', 'stale'].includes(review.status)
    const pending = review ? pendingEdits(review) : []
    const state = stateOf(f, !!onResume)
    const on = highlighted === f.id
    return <section className={'request' + (on ? ' on' : '')} key={f.id} aria-label={f.message}>
      <button className="request-head" aria-pressed={on} title={on ? 'Stop marking its changes' : 'Mark its changes on the board'}
        aria-label={(on ? 'Stop highlighting ' : 'Highlight ') + f.message} onClick={() => onHighlight(on ? undefined : f)}>
        <span className="request-meta"><span className="request-target">{f.create ? 'New node from ' + targetOf(f) : targetOf(f)}</span>
          {state && <span className={'request-state' + (f.pending !== undefined ? ' busy' : '')}>{f.pending !== undefined && !/Paused|Queued/.test(state) && <Loader size={11} className="spin" />}{state}</span>}</span>
        <span className="request-title">{f.message}</span>
      </button>
      {predecessor && <small className="thread-origin">Follow-up to “{predecessor.message}”</small>}
      {f.pending === undefined && f.text && <p className="request-reply"><NodeText text={f.text} /></p>}
      {review && <>
        {review.status === 'stale' && <p className="request-reply">The plan changed. Refresh this proposal to check it again.</p>}
        {!!review.steps.length && <details className="breakdown"><summary>Steps {review.steps.length}</summary>
          <ol>{review.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
        </details>}
        {!!review.edits.length && <details className="breakdown"><summary>Changes {review.edits.length}</summary>
          {review.edits.map(edit => {
            const outcome = edit.state === 'accepted' ? 'Accepted' : edit.state === 'rejected' ? 'Rejected' : editable ? 'Suggested' : edit.kind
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
        {editable && !updating && <div className="review-actions">
          {(review.conflicts.length > 0 || review.status === 'stale' || pending.length > 0) && <button className="action" disabled={busy || !!unresolved(review)}
            onClick={() => onAction(f, review.conflicts.length || review.status === 'stale' ? 'revise' : 'apply')}>
            {review.status === 'stale' ? 'Refresh proposal' : review.conflicts.length ? 'Update proposal' : 'Accept all'}
          </button>}
          <button className="discard" disabled={busy} onClick={() => onAction(f, 'discard')}>{pending.length ? 'Reject all' : 'Discard'}</button>
          {!!unresolved(review) && <small>{unresolved(review)} unresolved</small>}
        </div>}
      </>}
    </section>
  }

  const summary = working.length ? (working.length === 1 ? '1 request working' : working.length + ' requests working')
    : open.length ? (open.length === 1 ? '1 proposal to review' : open.length + ' proposals to review') : 'Planner'
  return <aside className={'activity' + (expanded ? ' expanded' : '')} aria-label="Planner activity">
    <button className="activity-head" aria-expanded={expanded} aria-label={expanded ? 'Collapse planner activity' : 'Expand planner activity'}
      title="Right-click a card to ask about it, or the board to ask about everything" onClick={() => onExpand(!expanded)}>
      {working.length ? <Loader size={14} className="spin" /> : <MessageSquare size={14} />}
      <span>{summary}</span>
      {decisions > 0 && <i className="activity-count amber" title="Decisions needed">{decisions}</i>}
      {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
    </button>
    {onResume && <button className="action activity-resume" onClick={onResume}>Resume planning</button>}
    {!expanded && !!working.length && <div className="activity-working" role="status" aria-label="Working requests">
      {working.slice(0, 4).map(f => <button key={f.id} className={'activity-row' + (highlighted === f.id ? ' on' : '')} title={f.message}
        onClick={() => onHighlight(highlighted === f.id ? undefined : f)}>
        {/Paused|Queued/.test(stateOf(f, !!onResume)) ? <span className="activity-dot" /> : <Loader size={12} className="spin" />}
        <strong>{stateOf(f, !!onResume)}</strong><span>{f.message}</span>
      </button>)}
      {working.length > 4 && <small>and {working.length - 4} more</small>}
    </div>}
    {expanded && <div className="activity-list" role="list" aria-label={'Requests in ' + project}>
      {ordered.length ? ordered.map(f => <div role="listitem" key={f.id}>{request(f)}</div>)
        : <p className="activity-empty">Right-click a card to ask about it, or the empty board to ask about the whole plan.</p>}
    </div>}
  </aside>
}
