// Right-click a node to chat about it, right-click empty canvas to add a node,
// and show active/reviewable turns in a compact floating list when busy.
import React, { useEffect, useRef, useState } from 'react'
import { ArrowUp, Check, ChevronDown, ChevronRight, CircleCheck, FilePenLine, Loader, Plus, Scale, X } from 'lucide-react'
import { areaName, conflictsOf, nodeOf, pathTo, readingOf, readyOf, rootOf } from './model'
import type { FeedItem, Project } from './model'

export type AskAt = { here?: string; answering?: string; direct?: boolean; create?: { under?: string } }

function Prompt({ label, placeholder, onSend, autoFocus = true }: { label: string; placeholder: string; onSend: (text: string) => void; autoFocus?: boolean }) {
  const [text, setText] = useState('')
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (autoFocus) ref.current?.focus()
  }, [autoFocus])
  const send = () => {
    if (!text.trim()) return
    onSend(text.trim())
    setText('')
  }
  return (
    <div className="ncprompt">
      <textarea
        ref={ref}
        aria-label={label}
        rows={1}
        value={text}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            send()
          }
        }}
      />
      <button className="send small" aria-label="Send" title="Send" disabled={!text.trim()} onClick={send}>
        <ArrowUp size={15} />
      </button>
    </div>
  )
}

function Exchange({ f, p, here, onAsk }: { f: FeedItem; p: Project; here: string; onAsk: (text: string, at: AskAt) => void }) {
  const turn = f.turn
  const queued = f.pending !== undefined && f.leadRun === undefined
  return (
    <li className={'ncx' + (f.review === 'ready' ? ' ready' : '')}>
      <p className="ncyou">{f.message}</p>
      {f.pending !== undefined ? (
        <p className="ncstate">
          <Loader size={12} className="spin" />
          {queued ? 'Queued…' : 'Working…'}
        </p>
      ) : (
        <>
          <p className="nclead">{f.text}</p>
          {!!turn?.changes.length && (
            <ul className="ncchanges" aria-label="Plan changes">
              {turn.changes.slice(0, 8).map((c, i) => (
                <li key={i}>
                  <FilePenLine size={11} />
                  {c}
                </li>
              ))}
              {turn.changes.length > 8 && <li className="faint">+{turn.changes.length - 8} more</li>}
            </ul>
          )}
          {turn?.conflict && (
            <div className="ncconflict">
              <strong>
                <Scale size={12} /> {turn.conflict.question}
              </strong>
              {turn.conflict.answered ? (
                <small>Answered: “{turn.conflict.answered}”</small>
              ) : (
                <span className="inlineopts block">
                  {turn.conflict.options.map((o) => (
                    <button key={o} className="mini" onClick={() => onAsk(o, { answering: f.id, here: turn.node, direct: true })}>
                      {o}
                    </button>
                  ))}
                </span>
              )}
            </div>
          )}
          {turn?.node && turn.node !== here && <small className="ncfiled">{f.create ? 'Created' : 'Filed under'} {areaName(p, turn.node)}</small>}
        </>
      )}
    </li>
  )
}

export function NodeChat({
  p,
  id,
  style,
  onAsk,
  onAccept,
  onNewHere,
  onClose,
}: {
  p: Project
  id: string
  style: React.CSSProperties
  onAsk: (text: string, at: AskAt) => void
  onAccept: (ids: string[]) => void
  onNewHere: () => void
  onClose: () => void
}) {
  const a = p.areas.find((x) => x.id === id)
  const list = useRef<HTMLUListElement>(null)
  const sentFrom = (f: FeedItem) => (f.create ? f.create.under : f.here ?? rootOf(p)?.id)
  const about = p.feed.filter((f) => f.role === 'lead' && (f.turn?.node === id || sentFrom(f) === id))
  const recent = about.slice(-4)
  const ready = about.filter((f) => f.review === 'ready' && f.pending === undefined && f.turn?.node === id)
  const working = about.some((f) => f.pending !== undefined)
  useEffect(() => {
    list.current?.lastElementChild?.scrollIntoView({ block: 'end' })
  }, [recent.length, recent[recent.length - 1]?.text])
  if (!a) return null
  return (
    <div className="nodechat" role="dialog" aria-label={'Chat about ' + a.name} style={style} onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
      <div className="nchead">
        <div>
          <strong>{a.name}</strong>
        </div>
        <button className="iconbtn" aria-label="New node under this" title={`New node under ${a.name}`} onClick={onNewHere}>
          <Plus size={14} />
        </button>
        <button className="iconbtn" aria-label="Close chat" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      {recent.length > 0 && (
        <ul className="ncthread" ref={list}>
          {recent.map((f) => (
            <Exchange key={f.id} f={f} p={p} here={id} onAsk={onAsk} />
          ))}
        </ul>
      )}
      {ready.length > 0 && !working && (
        <div className="ncreview">
          <span>
            <CircleCheck size={13} /> Ready for review
          </span>
          <button className="accept" onClick={() => onAccept(ready.map((f) => f.id))}>
            <Check size={13} /> Accept
          </button>
        </div>
      )}
      <Prompt label={'Message about ' + a.name} placeholder={`Message ${a.name}…`} onSend={(text) => onAsk(text, { here: id, direct: true })} />
    </div>
  )
}

export function NewNode({
  p,
  under,
  style,
  onCreate,
  onClose,
}: {
  p: Project
  under?: string
  style: React.CSSProperties
  onCreate: (text: string, under?: string) => void
  onClose: () => void
}) {
  const [parent, setParent] = useState(under ?? '')
  const root = rootOf(p)
  const options = p.areas.filter((a) => a.id !== root?.id)
  return (
    <div className="nodechat newnode" role="dialog" aria-label="New node" style={style} onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
      <div className="nchead">
        <div>
          <strong>New node</strong>
        </div>
        <button className="iconbtn" aria-label="Close" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <label className="ncwhere">
        <span>Where</span>
        <select aria-label="Where it goes" value={parent} onChange={(e) => setParent(e.target.value)}>
          <option value="">Auto</option>
          {root && <option value={root.id}>Top level</option>}
          {options.map((a) => (
            <option key={a.id} value={a.id}>
              {'  '.repeat(Math.max(0, pathTo(p, a.id).length - 2))}Under {a.name}
            </option>
          ))}
        </select>
      </label>
      <Prompt label="Describe the new node" placeholder="Describe the new node…" onSend={(text) => onCreate(text, parent || undefined)} />
    </div>
  )
}

export function Activity({ p, onOpen, onAccept }: { p: Project; onOpen: (node: string) => void; onAccept: (ids: string[]) => void }) {
  const key = 'codeboard.activity.closed'
  const [closed, setClosed] = useState(() => {
    try {
      return localStorage.getItem(key) === '1'
    } catch {
      return false
    }
  })
  const toggle = () => {
    setClosed(!closed)
    try {
      localStorage.setItem(key, closed ? '0' : '1')
    } catch {
      /* not remembered */
    }
  }
  const working = readingOf(p)
  const ready = readyOf(p)
  const asks = conflictsOf(p)
  const total = working.length + ready.length + asks.length
  if (!total) return null
  const label = (f: FeedItem) => (f.create && f.pending !== undefined ? 'New node' : areaName(p, nodeOf(p, f)))
  const snippet = (s?: string) => ((s ?? '').length > 90 ? s!.slice(0, 88) + '…' : s ?? '')
  return (
    <section className={'activity' + (closed ? ' closed' : '')} aria-label="Activity">
      <button className="acthead" aria-expanded={!closed} onClick={toggle}>
        {closed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
        {working.length > 0 && (
          <span className="actpill blue">
            <i className="dot blue pulse" />
            {working.length} working
          </span>
        )}
        {ready.length > 0 && <span className="actpill green">{ready.length} to review</span>}
        {asks.length > 0 && <span className="actpill amber">{asks.length} asking</span>}
      </button>
      {!closed && (
        <div className="actbody">
          {asks.length > 0 && (
            <div className="actgroup" role="group" aria-label="Asking you">
              <h4>Asking you</h4>
              {asks.map((f) => (
                <button key={f.id} className="actitem amber" onClick={() => onOpen(nodeOf(p, f))}>
                  <b>{label(f)}</b>
                  <span>{snippet(f.turn?.conflict?.question)}</span>
                </button>
              ))}
            </div>
          )}
          {working.length > 0 && (
            <div className="actgroup" role="group" aria-label="Working">
              <h4>Working</h4>
              {working.map((f) => (
                <button key={f.id} className="actitem blue" onClick={() => onOpen(nodeOf(p, f))}>
                  <b>
                    {f.leadRun === undefined ? null : <Loader size={11} className="spin" />}
                    {label(f)}
                    {f.leadRun === undefined && <em> · queued</em>}
                  </b>
                  <span>{snippet(f.message)}</span>
                </button>
              ))}
            </div>
          )}
          {ready.length > 0 && (
            <div className="actgroup" role="group" aria-label="Ready for review">
              <h4>
                Ready for review
                {ready.length > 1 && (
                  <button className="linkish" onClick={() => onAccept(ready.map((f) => f.id))}>
                    Accept all
                  </button>
                )}
              </h4>
              {ready.map((f) => (
                <div key={f.id} className="actrow">
                  <button className="actitem green" onClick={() => onOpen(nodeOf(p, f))}>
                    <b>{label(f)}</b>
                    <span>{snippet(f.text)}</span>
                    {!!f.turn?.changes.length && <small>{f.turn.changes.length} change{f.turn.changes.length > 1 && 's'}</small>}
                  </button>
                  <button className="iconbtn accepticon" aria-label={'Accept ' + label(f)} title="Accept" onClick={() => onAccept([f.id])}>
                    <Check size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
