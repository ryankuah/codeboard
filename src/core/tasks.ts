// Delegated tasks (MCP delegate_task): a thread hands work to a new thread card, on any agent and model. The child is a
// real thread linked to its parent (a tab in the parent's side panel, or a card beside it). Tasks run on their own;
// when they settle, the parent is woken with one message listing them (only once it isn't busy). Pure: shared by the
// renderer and unit tests.
import { addAgentCard, patchThreadProps, sendMessage } from './board.ts'
import type { AgentCardPlacement } from './board.ts'
import type { AgentTarget, Board, Card, DelegatedTask, TaskStatus } from './model.ts'
import { cardLink, cardOf, isRunning, isThreadCard, threadPropsOf } from './model.ts'

/** Longest task summary given back to the parent. */
const SUMMARY_CHARS = 1200

export type TaskState = {
  id: string
  title: string
  status: TaskStatus
  link: string
  /** The task's latest reply (cut to a summary), once it has one. */
  summary?: string
  error?: string
  startedAt: number
}

/** The thread's delegated task, if it is one. */
export function taskOf(c: Card | undefined): DelegatedTask | undefined {
  return c && isThreadCard(c) ? threadPropsOf(c).task : undefined
}

export function taskStatusOf(c: Card): TaskStatus {
  const tp = threadPropsOf(c)
  if (tp.task?.cancelled) return 'cancelled'
  const last = [...tp.messages].reverse().find((m) => m.role === 'agent')
  if (!last || last.status === 'running') return 'running'
  if (last.status === 'cancelled') return 'cancelled'
  if (last.status === 'failed') return 'failed'
  return 'completed'
}

export function taskStateOf(c: Card): TaskState {
  const tp = threadPropsOf(c)
  const last = [...tp.messages].reverse().find((m) => m.role === 'agent' && m.status !== 'running')
  const text = last?.text.trim() ?? ''
  return {
    id: c.id,
    title: c.title,
    status: taskStatusOf(c),
    link: cardLink(c.id),
    ...(text ? { summary: text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS)}…` : text } : {}),
    ...(last?.error ? { error: last.error } : {}),
    startedAt: tp.task?.startedAt ?? c.createdAt,
  }
}

/** Tasks `parentId` delegated (not archived), oldest first. */
export function tasksOf(b: Board, parentId: string): Card[] {
  return b.cards.filter((c) => !c.archived && taskOf(c)?.parentId === parentId).sort((x, y) => x.createdAt - y.createdAt)
}

/** The tasks a thread is waiting on (still running). */
export function runningTasksOf(b: Board, parentId: string): Card[] {
  return tasksOf(b, parentId).filter((c) => taskStatusOf(c) === 'running')
}

export type DelegateSpec = {
  task: string
  title: string
  mode: 'async' | 'wait'
  target?: AgentTarget
  placement?: AgentCardPlacement
  near?: string
}

/**
 * Make the child thread for a delegated task and put the task in it as its first message (the runner starts the turn
 * for `replyId`).
 */
export function delegateTask(b: Board, parentId: string, spec: DelegateSpec, now = Date.now()): { board: Board; id: string; replyId: string } {
  const parent = cardOf(b, parentId)
  if (!parent || !isThreadCard(parent)) throw new Error('delegate_task needs a thread to delegate from')
  const task: DelegatedTask = { parentId, prompt: spec.task, mode: spec.mode, startedAt: now }
  const props = { messages: [], task, ...(spec.target ? { agentConnection: spec.target } : {}) }
  const made = addAgentCard(b, parentId, { kind: 'thread', title: spec.title, props, placement: spec.placement, near: spec.near }, now)
  const sent = sendMessage(made.board, made.id, spec.task, undefined, undefined, now)
  return { board: sent.board, id: made.id, replyId: sent.replyId }
}

/** Mark tasks as reported to their parent (it was woken about them, or a waiting call got the result). */
export function markTasksReported(b: Board, ids: string[], now = Date.now()): Board {
  let next = b
  for (const id of ids) next = patchThreadProps(next, id, (tp) => (tp.task ? { ...tp, task: { ...tp.task, reported: true } } : tp), now)
  return next
}

export function markTaskCancelled(b: Board, id: string, now = Date.now()): Board {
  return patchThreadProps(b, id, (tp) => (tp.task ? { ...tp, task: { ...tp.task, cancelled: true, reported: true } } : tp), now)
}

/** Threads to wake now, each with the tasks that settled since: only threads that aren't busy themselves. */
export function pendingWakes(b: Board): { parentId: string; tasks: Card[] }[] {
  const byParent = new Map<string, Card[]>()
  for (const c of b.cards) {
    const t = taskOf(c)
    if (!t || t.reported || c.archived || taskStatusOf(c) === 'running') continue
    byParent.set(t.parentId, [...(byParent.get(t.parentId) ?? []), c])
  }
  const out: { parentId: string; tasks: Card[] }[] = []
  for (const [parentId, tasks] of byParent) {
    const parent = cardOf(b, parentId)
    if (!parent || parent.archived || !isThreadCard(parent) || isRunning(parent)) continue
    out.push({ parentId, tasks: tasks.sort((x, y) => x.createdAt - y.createdAt) })
  }
  return out
}

const STATUS_WORD: Record<TaskStatus, string> = { running: 'is still running', completed: 'finished', failed: 'failed', cancelled: 'was stopped' }

/** The wake message: which tasks settled, how, and what they said (with links to their threads). */
export function wakeText(tasks: TaskState[]): string {
  return tasks
    .map((t) => {
      const head = `Task [${t.title}](${t.link}) ${STATUS_WORD[t.status]}.`
      const body = t.status === 'failed' && t.error ? `Error: ${t.error}` : t.summary ? `Summary:\n${t.summary}` : ''
      return body ? `${head}\n${body}` : head
    })
    .join('\n\n')
}

/** Wake the parent: report the tasks and send the wake message as a new turn (the runner starts `replyId`). */
export function wakeParent(b: Board, parentId: string, taskIds: string[], now = Date.now()): { board: Board; replyId: string } {
  const states = taskIds.map((id) => cardOf(b, id)).filter((c): c is Card => Boolean(c)).map(taskStateOf)
  const reported = markTasksReported(b, taskIds, now)
  const sent = sendMessage(reported, parentId, wakeText(states), undefined, undefined, now)
  // The message is Codeboard's, not the user's: it's shown as a notice.
  const board = patchThreadProps(sent.board, parentId, (tp) => {
    const msgs = [...tp.messages]
    const i = msgs.findIndex((m) => m.id === sent.replyId) - 1
    if (i >= 0) msgs[i] = { ...msgs[i], wake: { tasks: states.map((s) => ({ id: s.id, title: s.title, status: s.status })) } }
    return { ...tp, messages: msgs }
  }, now)
  return { board, replyId: sent.replyId }
}
