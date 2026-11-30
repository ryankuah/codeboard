import React, { useEffect, useRef, useState } from 'react'
import { AlertTriangle, ArrowUpRight, Check, ChevronRight, FilePenLine, ListTree, Loader, MessageSquare, PanelRightClose, Plus, Trash2 } from 'lucide-react'
import type { Area, FeedItem } from './model'
import type { Decision } from './review'
import { NodeText } from './text'
import { unresolved } from './review'

type Props = {
  tree: string; turns: FeedItem[]; areas: Area[]; isBusy: (id: string) => boolean; children: React.ReactNode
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

export function TreeChat({ tree, turns, areas, isBusy, children, onClose, onVisit, onAnswer, onLegacyAnswer, onAction }: Props) {
  const list = useRef<HTMLDivElement>(null)
  const last = turns.at(-1)
  useEffect(() => {
    const el = list.current
    if (el && last) {
      const exchange = el.querySelector<HTMLElement>('[data-message="' + CSS.escape(last.id) + '"]')
      if (exchange) el.scrollTop += exchange.getBoundingClientRect().top - el.getBoundingClientRect().top - 12
    }
  }, [tree, last?.id, last?.pending])
  const names = new Map(areas.map(a => [a.id, a.name]))
  const needsReview = (f: FeedItem) => f.turn?.review?.status === 'ready' || f.turn?.review?.status === 'stale'
  const proposals = turns.filter(needsReview)
  function exchange(f: FeedItem) {
    const busy = isBusy(f.id)
    const predecessor = turns.find(t => t.id === f.continuation?.target)
    const review = f.turn?.review
    const legacy = f.turn?.conflict
    const editable = !!review && ['ready', 'stale'].includes(review.status)
    const pending = f.pending !== undefined
    if (f.applies && !pending && f.text === 'Changes applied.') return null
    return <div className="exchange" key={f.id} data-message={f.id}>
      {!f.applies && <p className="ncyou">{f.revises ? 'Refresh proposal' : f.message}</p>}
      {predecessor && !pending && <small className="thread-origin">Follow-up to “{predecessor.message}”</small>}
      <p className="nclead" role={pending ? 'status' : undefined}>{pending && <Loader size={12} className="spin" />} <NodeText text={f.text} /></p>
      {review && <>
        {!!review.steps.length && <details className="breakdown"><summary>Request breakdown</summary><ol>{review.steps.map((s, i) => <li key={i}>{s}</li>)}</ol></details>}
        {!!review.edits.length && <div className="review-group"><h3>{review.status === 'applied' ? 'Applied changes' : 'Proposed changes'} <span>{review.edits.length}</span></h3>
          {review.edits.map(edit => {
            const Icon = edit.kind === 'Add' ? Plus : edit.kind === 'Remove' ? Trash2 : FilePenLine
            const preview = editable || !names.has(edit.node)
            return <button key={edit.node} className="edit-row" title={edit.node}
              aria-label={edit.kind + ' ' + edit.name} onClick={() => onVisit(f, edit.node, preview)}>
              <Icon size={14} /><span><small>{edit.kind}</small><strong>{edit.name}</strong>{edit.detail && <span className="edit-detail">{edit.detail}</span>}</span><ChevronRight size={14} />
            </button>
          })}
        </div>}
        {!!review.conflicts.length && <div className="review-group"><h3>Conflicts <span>{review.conflicts.length}</span></h3>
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
      {legacy && <ConflictRow conflict={{ ...legacy, node: f.turn?.node ?? '.', answer: legacy.answered }} name={names.get(f.turn?.node ?? '.') ?? tree}
        locked={!!legacy.answered || busy} onVisit={() => onVisit(f, f.turn?.node ?? '.', false)} onAnswer={s => onLegacyAnswer(f, s)} />}
      {!!f.turn?.changes.length && <ul className="ncchanges">{f.turn.changes.map((c,i) => <li key={i}>{c}</li>)}</ul>}
    </div>
  }
  return <aside id="planner-sidebar" className="planner-chat" aria-label="Planner chat">
    <header><MessageSquare size={16} /><div><h2>Planner</h2><span>{tree}</span></div>
      <button className="iconbtn" title="Collapse planner" aria-label="Collapse planner" onClick={onClose}><PanelRightClose size={17} /></button></header>
    <div className="chat-scroll" ref={list} aria-label="Conversation">
      {!turns.length && <div className="chat-empty"><ListTree size={21} /><p>What would you like to plan?</p></div>}
      {turns.filter(f => !needsReview(f)).map(exchange)}
      {proposals.length > 0 && <section className="proposal-tray" aria-label="Proposals to review">
        <h3>Proposals to review <span>{proposals.length}</span></h3>
        {proposals.map(exchange)}
      </section>}
    </div>
    <div className="chat-input">{children}</div>
  </aside>
}
