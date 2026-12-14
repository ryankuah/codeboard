// Structured turn trace UI modeled on T3 Code's ChatView work log:
// - Live "Working for Xs" timer that folds into "Worked for Xs" / "Stopped after Xs" when settled
// - Collapsible thinking/reasoning rows
// - Compact expandable "Tasks X/Y" plan bar
// - One-line expandable tool & fileChange rows (command output, colored unified diffs, read/search/web/mcp/subagent)
// - Inline Approval & User-Question cards inside the thread
import React, { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleDot,
  Eye,
  Globe,
  Hammer,
  Loader2,
  Minimize2,
  Search,
  Shield,
  SquarePen,
  Terminal,
  XCircle,
} from 'lucide-react'
import { markdownToHtml } from '../core/html'
import type { Message, PlanTask, ToolCategory, TraceItem } from '../core/model'
import { groupTrace } from '../core/trace'
import type { TraceGroup } from '../core/trace'
import { RichBody } from './rich'

const EMPTY_ITEMS: TraceItem[] = []

export type RequestResponseHandler = (
  replyId: string,
  requestId: string,
  response: { decision?: string; answers?: Record<string, string | string[]>; feedback?: string; label?: string },
) => void

function formatDurationMs(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return `${sec}s`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return s ? `${m}m ${s}s` : `${m}m`
}

function LiveElapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])
  return <span className="trace-tabular">{formatDurationMs(now - startedAt)}</span>
}

function categoryIcon(cat: ToolCategory, size = 13) {
  switch (cat) {
    case 'command':
      return <Terminal size={size} />
    case 'edit':
      return <SquarePen size={size} />
    case 'read':
      return <Eye size={size} />
    case 'search':
      return <Search size={size} />
    case 'web':
      return <Globe size={size} />
    case 'subagent':
      return <Bot size={size} />
    default:
      return <Hammer size={size} />
  }
}

function ReasoningRow({ item, boardId, codebasePath }: { item: Extract<TraceItem, { kind: 'reasoning' }>; boardId: string; codebasePath?: string }) {
  const [open, setOpen] = useState(false)
  const preview = item.text.replace(/\s+/g, ' ').trim()
  const html = useMemo(() => (open ? markdownToHtml(item.text) : ''), [open, item.text])
  return (
    <div className="trace-row reasoning">
      <button type="button" className="trace-line" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="trace-icon">
          <Brain size={13} />
        </span>
        <span className={`trace-label${item.streaming ? ' shimmer' : ''}`}>
          {open ? (item.streaming ? 'Thinking' : 'Thought') : preview || 'Thinking…'}
        </span>
        <span className="trace-chevron">{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
      </button>
      {open && (
        <div className="trace-details trace-reasoning-body nodrag nowheel">
          <RichBody boardId={boardId} codebasePath={codebasePath} html={html} />
        </div>
      )}
    </div>
  )
}

function renderToolSummary(category: ToolCategory, summary: string) {
  if (category === 'command') {
    return (
      <>
        <span className="trace-verb">Run</span> <span className="trace-target mono">{summary}</span>
      </>
    )
  }
  const m = summary.match(/^(Read|Search|Edit|Write|Open|List|Delete|Create|Fetch|Browse|Inspect)\s+(.+)$/)
  if (m) {
    return (
      <>
        <span className="trace-verb">{m[1]}</span> <span className="trace-target mono">{m[2]}</span>
      </>
    )
  }
  return summary
}

function GroupRow({ group, server, children }: { group: TraceGroup; server?: boolean; children(): React.ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={`trace-row ${server ? 'trace-server' : 'trace-method'}`}>
      <button type="button" className="trace-line" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="trace-icon">
          {group.busy ? <Loader2 size={13} className="spin" /> : server ? <Hammer size={13} /> : <CircleDot size={11} />}
        </span>
        <span className="trace-label">
          {server && group.label && <span className="trace-verb">MCP · </span>}
          {group.label || 'Other tools'}
        </span>
        {group.failed > 0 && <span className="trace-exit-badge">{group.failed} failed</span>}
        <span className="trace-step-count">{group.count} call{group.count === 1 ? '' : 's'}</span>
        <span className="trace-chevron">{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
      </button>
      {open && <div className="trace-children">{children()}</div>}
    </div>
  )
}

function ToolRow({ item, step }: { item: Extract<TraceItem, { kind: 'tool' }>; step?: number }) {
  const [open, setOpen] = useState(false)
  const expandable = Boolean(item.input || item.output || item.exitCode !== undefined)
  const showExitBadge = typeof item.exitCode === 'number' && item.exitCode !== 0
  const isError = item.status === 'failed' || item.status === 'declined' || showExitBadge
  const isBusy = item.status === 'running' || item.status === 'pending'
  const summary = item.title || item.input?.split('\n')[0] || item.name
  const preview = step && (item.title && item.title !== item.name ? item.title : item.input?.replace(/\s+/g, ' ').trim())
  return (
    <div className={`trace-row${isError ? ' err' : ''}`}>
      <button
        type="button"
        className="trace-line"
        aria-expanded={expandable ? open : undefined}
        disabled={!expandable}
        onClick={() => expandable && setOpen((v) => !v)}
      >
        <span className="trace-icon">{isBusy ? <Loader2 size={13} className="spin" /> : categoryIcon(item.category)}</span>
        <span className="trace-label">
          {step ? <><span className="trace-verb">Step {step}</span> · {preview || item.status}</> : renderToolSummary(item.category, summary)}
        </span>
        {showExitBadge && <span className="trace-exit-badge">exit {item.exitCode}</span>}
        {isError && !showExitBadge && <XCircle size={12} className="trace-err-icon" />}
        <span className="trace-chevron">{expandable ? (open ? <ChevronDown size={12} /> : <ChevronRight size={12} />) : null}</span>
      </button>
      {open && expandable && (
        <div className="trace-details trace-tool-body nodrag nowheel">
          {item.input && <pre className="trace-code-in">{item.input}</pre>}
          {item.output && <pre className="trace-code-out">{item.output}</pre>}
          {!item.output && isBusy && <span className="trace-muted">Running…</span>}
        </div>
      )}
    </div>
  )
}

/**
 * A native subagent (Claude's Task/Agent tool, Codex's spawn_agent): one row with its step count; opened, the prompt,
 * the steps it took (nested, any depth) and what it reported back.
 */
function SubagentRow({ item, steps, renderSteps }: { item: Extract<TraceItem, { kind: 'tool' }>; steps: TraceItem[]; renderSteps(items: TraceItem[]): React.ReactNode }) {
  const [open, setOpen] = useState(false)
  const isBusy = item.status === 'running' || item.status === 'pending'
  const isError = item.status === 'failed' || item.status === 'declined'
  const expandable = Boolean(steps.length || item.input || item.output)
  return (
    <div className={`trace-row subagent${isError ? ' err' : ''}`}>
      <button type="button" className="trace-line" aria-expanded={expandable ? open : undefined} disabled={!expandable} onClick={() => expandable && setOpen((v) => !v)}>
        <span className="trace-icon">{isBusy ? <Loader2 size={13} className="spin" /> : <Bot size={13} />}</span>
        <span className={`trace-label${isBusy ? ' shimmer' : ''}`}>{item.title || item.name}</span>
        {steps.length > 0 && (
          <span className="trace-step-count">
            {steps.length} step{steps.length === 1 ? '' : 's'}
          </span>
        )}
        {isError && <XCircle size={12} className="trace-err-icon" />}
        <span className="trace-chevron">{expandable ? open ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : null}</span>
      </button>
      {open && (
        <div className="trace-subagent-body">
          {item.input && <pre className="trace-details trace-code-in nodrag nowheel">{item.input}</pre>}
          {steps.length > 0 && <div className="trace-children">{renderSteps(steps)}</div>}
          {item.output && <pre className="trace-details trace-code-out nodrag nowheel">{item.output}</pre>}
        </div>
      )}
    </div>
  )
}

function FileChangeRow({ item }: { item: Extract<TraceItem, { kind: 'fileChange' }> }) {
  const [open, setOpen] = useState(false)
  const expandable = Boolean(item.patch)
  const isBusy = item.status === 'running' || item.status === 'pending'
  const isError = item.status === 'failed'
  return (
    <div className={`trace-row${isError ? ' err' : ''}`}>
      <button
        type="button"
        className="trace-line"
        aria-expanded={expandable ? open : undefined}
        disabled={!expandable}
        onClick={() => expandable && setOpen((v) => !v)}
      >
        <span className="trace-icon">{isBusy ? <Loader2 size={13} className="spin" /> : <SquarePen size={13} />}</span>
        <span className="trace-label">
          <span className="trace-verb">Edit</span> <span className="trace-target mono">{item.path}</span>
        </span>
        {(item.additions || item.deletions) ? (
          <span className="trace-diff-stats">
            {item.additions ? <span className="add">+{item.additions}</span> : null}
            {item.deletions ? <span className="del">-{item.deletions}</span> : null}
          </span>
        ) : null}
        {expandable && <span className="trace-chevron">{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>}
      </button>
      {open && item.patch && (
        <pre className="trace-details trace-diff-body nodrag nowheel">
          {item.patch.split('\n').map((line, i) => {
            const cls =
              line.startsWith('+') && !line.startsWith('+++')
                ? 'diff-add'
                : line.startsWith('-') && !line.startsWith('---')
                  ? 'diff-del'
                  : line.startsWith('@@')
                    ? 'diff-hunk'
                    : ''
            return (
              <div key={i} className={cls}>
                {line}
              </div>
            )
          })}
        </pre>
      )}
    </div>
  )
}

function NoticeRow({ item }: { item: Extract<TraceItem, { kind: 'notice' }> }) {
  const [open, setOpen] = useState(false)
  const isCompact = item.noticeKind === 'compaction'
  const tokenText =
    isCompact && item.beforeTokens && item.afterTokens
      ? ` (${Math.round(item.beforeTokens / 1000)}k → ${Math.round(item.afterTokens / 1000)}k)`
      : ''
  const expandable = Boolean(item.detail)
  return (
    <div className={`trace-row notice-${item.noticeKind}`}>
      <button
        type="button"
        className="trace-line"
        disabled={!expandable}
        aria-expanded={expandable ? open : undefined}
        onClick={() => expandable && setOpen((v) => !v)}
      >
        <span className="trace-icon">
          {item.status === 'running' ? <Loader2 size={13} className="spin" /> : isCompact ? <Minimize2 size={13} /> : <AlertTriangle size={13} />}
        </span>
        <span className="trace-label">
          {item.title}
          {tokenText}
        </span>
        {expandable && <span className="trace-chevron">{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>}
      </button>
      {open && item.detail && <pre className="trace-details trace-code-out nodrag nowheel">{item.detail}</pre>}
    </div>
  )
}

function ApprovalRequestCard({
  item,
  replyId,
  onRespond,
}: {
  item: Extract<TraceItem, { kind: 'request' }>
  replyId: string
  onRespond?: RequestResponseHandler
}) {
  const [busy, setBusy] = useState(false)
  if (item.status !== 'pending') {
    return (
      <div className="trace-row">
        <div className="trace-line">
          <span className="trace-icon">
            <Shield size={13} />
          </span>
          <span className="trace-label">
            {item.title} · <strong>{item.resolution || (item.status === 'cancelled' ? 'Cancelled' : 'Resolved')}</strong>
          </span>
        </div>
      </div>
    )
  }

  const opts = item.options?.length
    ? item.options
    : [
        { id: 'accept', label: 'Approve', decision: 'accept' as const },
        { id: 'acceptForSession', label: 'Always allow', decision: 'acceptForSession' as const },
        { id: 'decline', label: 'Decline', decision: 'decline' as const },
      ]
  const warnings = opts.map((o) => o.warning).filter(Boolean)

  return (
    <div className="trace-request-card approval nodrag" role="group" aria-label={item.title}>
      <div className="trace-request-head">
        <Shield size={13} className="warn-icon" />
        <span>Waiting for approval · {item.title}</span>
      </div>
      {(item.command || item.detail) && <pre className="trace-request-code">{item.command || item.detail}</pre>}
      {item.reason && <div className="trace-request-reason">{item.reason}</div>}
      {warnings.map((w, i) => (
        <div key={i} className="trace-request-warn">
          <AlertTriangle size={12} /> {w}
        </div>
      ))}
      <div className="trace-request-actions">
        {opts.map((opt) => (
          <button
            key={opt.id}
            type="button"
            disabled={busy}
            className={`trace-req-btn${opt.decision === 'accept' ? ' primary' : opt.decision === 'decline' || opt.decision === 'cancel' ? ' subtle' : ''}`}
            onClick={() => {
              setBusy(true)
              onRespond?.(replyId, item.requestId, { decision: opt.decision, label: opt.label })
            }}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  )
}

function QuestionRequestCard({
  item,
  replyId,
  onRespond,
}: {
  item: Extract<TraceItem, { kind: 'request' }>
  replyId: string
  onRespond?: RequestResponseHandler
}) {
  const questions = item.questions ?? []
  const [selected, setSelected] = useState<Record<string, string[]>>({})
  const [custom, setCustom] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)

  if (item.status !== 'pending') {
    return (
      <div className="trace-row">
        <div className="trace-line">
          <span className="trace-icon">
            <Check size={13} />
          </span>
          <span className="trace-label">
            {item.title} · <strong>{item.resolution || 'Answered'}</strong>
          </span>
        </div>
      </div>
    )
  }

  const toggle = (qId: string, label: string, multi: boolean) => {
    setSelected((prev) => {
      const cur = prev[qId] ?? []
      if (multi) {
        return { ...prev, [qId]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label] }
      }
      return { ...prev, [qId]: [label] }
    })
  }

  const submit = () => {
    if (busy) return
    const answers: Record<string, string | string[]> = {}
    const summaryParts: string[] = []
    for (const q of questions) {
      const text = (custom[q.id] || '').trim()
      const picks = selected[q.id] ?? []
      if (q.multiSelect) {
        const all = text ? [...picks, text] : picks
        answers[q.id] = all
        if (all.length) summaryParts.push(all.join(', '))
      } else {
        const val = text || picks[0] || ''
        answers[q.id] = val
        if (val) summaryParts.push(val)
      }
    }
    setBusy(true)
    onRespond?.(replyId, item.requestId, { answers, label: summaryParts.join(' · ') || 'Submitted' })
  }

  return (
    <div className="trace-request-card question nodrag" role="group" aria-label={item.title}>
      {questions.map((q) => (
        <div key={q.id} className="trace-q-block">
          {q.header && <div className="trace-q-head">{q.header}</div>}
          <div className="trace-q-text">{q.question}</div>
          {q.options && q.options.length > 0 && (
            <div className="trace-q-opts">
              {q.options.map((opt) => {
                const picked = (selected[q.id] ?? []).includes(opt.label)
                return (
                  <button
                    key={opt.label}
                    type="button"
                    className={`trace-q-opt${picked ? ' on' : ''}`}
                    onClick={() => toggle(q.id, opt.label, Boolean(q.multiSelect))}
                  >
                    <span className="trace-q-dot">{picked ? <Check size={11} /> : <Circle size={11} />}</span>
                    <span className="trace-q-opt-body">
                      <strong>{opt.label}</strong>
                      {opt.description && <small>{opt.description}</small>}
                    </span>
                  </button>
                )
              })}
            </div>
          )}
          {q.allowCustomAnswer !== false && (
            <input
              type="text"
              className="trace-q-input"
              placeholder="Or type your own answer…"
              value={custom[q.id] || ''}
              onChange={(e) => setCustom((prev) => ({ ...prev, [q.id]: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !busy) {
                  e.preventDefault()
                  submit()
                }
              }}
            />
          )}
        </div>
      ))}
      <div className="trace-request-actions">
        <button type="button" className="trace-req-btn primary" disabled={busy} onClick={submit}>
          Submit answer
        </button>
        <button
          type="button"
          className="trace-req-btn subtle"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            onRespond?.(replyId, item.requestId, { decision: 'cancel', label: 'Dismissed' })
          }}
        >
          Dismiss
        </button>
      </div>
    </div>
  )
}

/** Compact expandable "Tasks X/Y" plan bar pinned at the top of a thread or turn. */
function TasksPlanBar({ tasks }: { tasks: PlanTask[] }) {
  const [expanded, setExpanded] = useState(false)
  if (!tasks.length) return null
  const done = tasks.filter((t) => t.status === 'completed').length
  const total = tasks.length
  const allDone = done === total
  const current = tasks.find((t) => t.status === 'running') ?? tasks.find((t) => t.status === 'pending')
  return (
    <div className="tasks-bar nodrag" aria-label={`Tasks ${done}/${total}`}>
      <button type="button" className="tasks-bar-head" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
        <span className="tasks-bar-title">Tasks</span>
        <span className="tasks-bar-cur">{allDone ? 'All done' : current?.text || ''}</span>
        <span className={`tasks-bar-count${allDone ? ' done' : ''}`}>
          {done}/{total}
        </span>
        <span className="trace-chevron">{expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
      </button>
      {expanded && (
        <ul className="tasks-bar-list">
          {tasks.map((t) => (
            <li key={t.id} className={`task-step ${t.status}`}>
              <span className="task-step-icon">
                {t.status === 'completed' ? (
                  <Check size={12} />
                ) : t.status === 'running' ? (
                  <CircleDot size={12} />
                ) : (
                  <Circle size={12} />
                )}
              </span>
              <span>{t.text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** Requests and reply text remain visible at every level of history disclosure. */
export function MessageTrace({
  message,
  hideHistory,
  boardId,
  codebasePath,
  onRespondRequest,
  children,
}: {
  children?: React.ReactNode
  message: Message
  hideHistory?: boolean
  boardId: string
  codebasePath?: string
  onRespondRequest?: RequestResponseHandler
}) {
  const running = message.status === 'running'
  const items = message.items ?? EMPTY_ITEMS
  // Steps a native subagent took are listed under its row, not in the turn's own list.
  const { workItems, stepsOf } = useMemo(() => {
    // Only subagent rows list steps: a step pointing anywhere else stays in the turn's list instead of vanishing.
    const ids = new Set(items.filter((it) => it.kind === 'tool' && it.category === 'subagent').map((it) => it.id))
    const parentOf = (it: TraceItem) => ('parentId' in it && it.parentId && ids.has(it.parentId) ? it.parentId : undefined)
    const steps = new Map<string, TraceItem[]>()
    const top: TraceItem[] = []
    for (const it of items) {
      if (it.kind === 'text' || it.kind === 'plan' || (it.kind === 'request' && it.status === 'pending')) continue
      const p = parentOf(it)
      if (!p) top.push(it)
      else {
        const children = steps.get(p)
        if (children) children.push(it)
        else steps.set(p, [it])
      }
    }
    return { workItems: top, stepsOf: steps }
  }, [items])
  const pendingRequests = useMemo(
    () => items.filter((it): it is Extract<TraceItem, { kind: 'request' }> => it.kind === 'request' && it.status === 'pending'),
    [items],
  )
  const latestPlan = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]
      if (it.kind === 'plan' && it.tasks.length) return it
    }
    return undefined
  }, [items])

  const [liveOpen, setLiveOpen] = useState(true)
  const [settledOpen, setSettledOpen] = useState(false)
  const expanded = running ? liveOpen : settledOpen
  const compacting = running && workItems.some((it) => it.kind === 'notice' && it.noticeKind === 'compaction' && it.status === 'running')
  const durationMs =
    message.startedAt && message.finishedAt && message.finishedAt >= message.startedAt
      ? message.finishedAt - message.startedAt
      : undefined

  const renderSteps = (steps: TraceItem[]): React.ReactNode => groupTrace(steps).map((entry) => {
    if (entry.kind === 'item') return renderItem(entry.item)
    const { group } = entry
    return (
      <GroupRow key={'server:' + group.label} group={group} server>
        {() => Array.from(group.tools.values(), (tool) => (
          <GroupRow key={tool.label} group={tool}>
            {() => tool.calls.map(({ item, step }) => <ToolRow key={item.id} item={item} step={step} />)}
          </GroupRow>
        ))}
      </GroupRow>
    )
  })

  const renderItem = (it: TraceItem): React.ReactNode => {
    if (it.kind === 'reasoning') return <ReasoningRow key={it.id} item={it} boardId={boardId} codebasePath={codebasePath} />
    if (it.kind === 'tool' && it.category === 'subagent') return <SubagentRow key={it.id} item={it} steps={stepsOf.get(it.id) ?? EMPTY_ITEMS} renderSteps={renderSteps} />
    if (it.kind === 'tool') return <ToolRow key={it.id} item={it} />
    if (it.kind === 'fileChange') return <FileChangeRow key={it.id} item={it} />
    if (it.kind === 'notice') return <NoticeRow key={it.id} item={it} />
    if (it.kind === 'request') {
      return it.requestKind === 'question' ? (
        <QuestionRequestCard key={it.id} item={it} replyId={message.id} onRespond={onRespondRequest} />
      ) : (
        <ApprovalRequestCard key={it.id} item={it} replyId={message.id} onRespond={onRespondRequest} />
      )
    }
    return null
  }

  const foldable = workItems.length > 0 || Boolean(latestPlan)
  const showHeader = !hideHistory && (running || foldable || durationMs !== undefined)
  const foldLabel =
    message.status === 'cancelled'
      ? durationMs !== undefined
        ? `Stopped after ${formatDurationMs(durationMs)}`
        : 'Stopped'
      : durationMs !== undefined
        ? `Worked for ${formatDurationMs(durationMs)}`
        : 'Worked'

  if (!showHeader && !pendingRequests.length && !children) return null

  return (
    <div className="msg-trace">
      {showHeader && (
        <button
          type="button"
          className={`trace-turn-header ${running ? 'running' : 'settled'}`}
          disabled={!foldable}
          aria-expanded={foldable ? expanded : undefined}
          onClick={() => (running ? setLiveOpen : setSettledOpen)((v) => !v)}
        >
          <span className="trace-turn-left">
            {foldable && (expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />)}
            {running ? (
              <>
                {compacting ? <Minimize2 size={13} className="spin-slow" /> : <Loader2 size={13} className="spin" />}
                <span>
                  {compacting ? 'Compacting for ' : 'Working for '}
                  {message.startedAt ? <LiveElapsed startedAt={message.startedAt} /> : '…'}
                </span>
              </>
            ) : <span>{foldLabel}</span>}
            {workItems.length > 0 && (
              <span className="trace-step-count">
                · {workItems.length} step{workItems.length === 1 ? '' : 's'}
              </span>
            )}
          </span>
          {!running && message.usage?.outputTokens ? (
            <span className="trace-usage-pill" title="Tokens (input / output)">
              {Math.round((message.usage.inputTokens || 0) / 1000)}k in · {message.usage.outputTokens} out
            </span>
          ) : null}
        </button>
      )}

      {showHeader && expanded && latestPlan && <TasksPlanBar tasks={latestPlan.tasks} />}
      {showHeader && expanded && workItems.length > 0 && <div className="trace-work-list">{renderSteps(workItems)}</div>}

      {children}
      {pendingRequests.map(renderItem)}
    </div>
  )
}
