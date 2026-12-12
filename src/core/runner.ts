// Runs replies through the native agent runtimes (Claude Agent SDK, Codex app-server, Antigravity ACP).
// Each thread card is one agent session. Event-driven streaming with one-active-writer-per-project serialization.
import {
  cancelReply,
  failReply,
  finishReplyDetailed,
  patchThreadProps,
  recordReplyFileChange,
  resolveReplyRequest,
  retryReply,
  sendMessage,
  settled,
  updateReplyUsage,
  upsertReplyItem,
} from './board.ts'
import { getCardCore } from './cards.ts'
import { cardAbsPath, isFileBacked, lockableFileOf } from './files.ts'
import type { Connection, ProviderKind, Show, Started } from './connections.ts'
import type { Board, MessageRef, TraceItem, TurnUsage } from './model.ts'
import { cardOf, deviceRefOf, isThreadCard, refCardKind, threadPropsOf } from './model.ts'
import type { ResolvedRef } from './prompts.ts'
import { formatUserTurnMessage, transcript } from './prompts.ts'

// Streamed reply text arrives as text items (mode 'append_text'); the reply's text is built from them.
export type AgentEvent =
  | { type: 'item'; threadId: string; runId?: string; item: TraceItem; mode?: 'upsert' | 'append_text' | 'append_output' }
  | { type: 'usage'; threadId: string; runId?: string; usage: TurnUsage; model?: string }
  | { type: 'file_change'; threadId: string; runId?: string; file: string }
  | {
      type: 'completed'
      threadId: string
      runId?: string
      text: string
      sessionId?: string
      provider?: ProviderKind
      model?: string
      providerMessageId?: string
      providerTurnId?: string
      changedFiles?: string[]
      usage?: TurnUsage
      finishedAt?: number
    }
  | { type: 'failed'; threadId: string; runId?: string; error: string; sessionId?: string }
  | { type: 'cancelled'; threadId: string; runId?: string }

export type AgentApi = {
  start(a: {
    requestId: string
    planDir: string
    readOnly: boolean
    title: string
    message: string
    connection: Connection
    projectId?: string
    cardThreadId?: string
    sessionId?: string
    provider?: ProviderKind
    device?: MessageRef['device'] | null
  }): Promise<Started>
  send(a: {
    thread: string
    sessionId?: string
    planDir: string
    readOnly: boolean
    message: string
    connection: Connection
    projectId?: string
    cardThreadId?: string
    provider?: ProviderKind
    device?: MessageRef['device'] | null
  }): Promise<Started>
  fork?(a: {
    provider: ProviderKind
    sessionId: string
    upToMessageId?: string
    lastTurnId?: string
    planDir: string
    readOnly: boolean
    connection: Connection
    projectId?: string
    cardThreadId?: string
  }): Promise<{ sessionId: string; threadId?: string }>
  respondRequest?(a: {
    thread: string
    requestId: string
    decision?: string
    answers?: Record<string, string | string[]>
    feedback?: string
  }): Promise<unknown>
  show(a: { thread: string; messages?: number }): Promise<Show>
  cancel(thread: string): Promise<unknown>
  onEvent?(cb: (event: AgentEvent) => void): () => void
}

export type RunnerHost = {
  agent(): AgentApi | undefined
  connection(): Connection | undefined
  /** Every saved connection: a thread on another agent (a delegated task's target) runs on that provider's. */
  connections?(): Connection[]
  board(projectId: string): Board | undefined
  codebasePath(projectId: string): string | undefined
  /** Replace a board in memory (synchronously) and schedule a save. */
  commit(projectId: string, fn: (b: Board) => Board): void
  /** Optional host hooks for repo-backed element files, assets, live browser cards & terminals. */
  readElementContext?(projectId: string, elementId: string): Promise<{ html?: string; state?: unknown; absPath?: string }>
  assetAbsPath?(projectId: string, name: string): Promise<string | undefined>
  writeElementHtml?(projectId: string, elementId: string, html: string): Promise<void>
}

const POLL_MS = 400
const WATCHDOG_MS = 5000
// A turn that sends nothing for this long (and isn't waiting on the user) is stopped. Long turns that keep working
// are fine; the runtimes have their own, shorter, stall watchdogs.
const QUIET_TIMEOUT_MS = 20 * 60 * 1000
// Events kept for turns whose start call hasn't returned yet (an agent can send its first events before that).
const MAX_EARLY_EVENTS = 1000

type Active = {
  projectId: string
  threadId: string
  replyId: string
  agentThread: string
  runId?: string
  provider: ProviderKind
  isWriter: boolean
  lastEventAt: number
  /** An approval or question is waiting for the user. */
  waitingOnUser: boolean
  changedFiles: Set<string>
}

type PendingWriter = {
  replyId: string
  run: () => void
}

type FileWaiter = {
  replyId: string
  paths: string[]
  run: () => void
}

export class Runner {
  private active = new Map<string, Active>()
  private activeWriters = new Map<string, string>()
  private writeQueue = new Map<string, PendingWriter[]>()
  /** Binary Office files a running turn references: path (lower-cased) → reply holding it. Other turns wait. */
  private fileLocks = new Map<string, string>()
  private fileWaiters: FileWaiter[] = []
  private earlyEvents: AgentEvent[] = []
  private timer?: ReturnType<typeof setInterval>
  private polling = false
  private unsubEvents?: () => void
  private subscribedAgent?: AgentApi
  private host: RunnerHost

  constructor(host: RunnerHost) {
    this.host = host
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    this.unsubEvents?.()
    this.unsubEvents = undefined
    this.subscribedAgent = undefined
  }

  send(projectId: string, threadId: string, text: string, quote?: string, refs?: MessageRef[]): void {
    if (!text.trim()) return
    let replyId = ''
    this.host.commit(projectId, (b) => {
      const r = sendMessage(b, threadId, text, quote, refs)
      replyId = r.replyId
      return r.board
    })
    if (replyId) void this.enqueueStart(projectId, threadId, replyId)
  }

  /** Start the turn for a reply that's already on the board (a delegated task's first message, a wake). */
  startReply(projectId: string, threadId: string, replyId: string): void {
    void this.enqueueStart(projectId, threadId, replyId)
  }

  retry(projectId: string, threadId: string, replyId: string): void {
    this.host.commit(projectId, (b) => retryReply(b, threadId, replyId))
    void this.enqueueStart(projectId, threadId, replyId)
  }

  cancel(projectId: string, threadId: string, replyId: string): void {
    // Remove from write queue if waiting for a sibling writer in the same project.
    const q = this.writeQueue.get(projectId)
    if (q) {
      const nextQ = q.filter((w) => w.replyId !== replyId)
      if (nextQ.length) this.writeQueue.set(projectId, nextQ)
      else this.writeQueue.delete(projectId)
    }
    this.fileWaiters = this.fileWaiters.filter((w) => w.replyId !== replyId)
    const a = this.active.get(replyId)
    this.active.delete(replyId)
    if (a?.isWriter) this.releaseWriter(a.projectId, a.replyId)
    this.releaseFiles(replyId)
    if (a?.agentThread) void this.host.agent()?.cancel(a.agentThread).catch(() => {})
    this.host.commit(projectId, (b) => cancelReply(b, threadId, replyId))
  }

  respondRequest(
    projectId: string,
    threadId: string,
    replyId: string,
    requestId: string,
    response: { decision?: string; answers?: Record<string, string | string[]>; feedback?: string; label?: string },
  ): void {
    const a = this.active.get(replyId)
    const resolution =
      response.label ||
      (response.decision
        ? response.decision === 'accept'
          ? 'Approved'
          : response.decision === 'acceptForSession'
            ? 'Approved for thread'
            : response.decision === 'decline'
              ? 'Declined'
              : 'Cancelled'
        : response.answers
          ? Object.values(response.answers)
              .map((v) => (Array.isArray(v) ? v.join(', ') : v))
              .filter(Boolean)
              .join(' · ') || 'Answered'
          : 'Responded')
    const status = response.decision === 'cancel' ? 'cancelled' : 'resolved'
    this.host.commit(projectId, (b) => resolveReplyRequest(b, threadId, replyId, requestId, resolution, status))
    if (a?.agentThread) {
      void this.host
        .agent()
        ?.respondRequest?.({
          thread: a.agentThread,
          requestId,
          decision: response.decision,
          answers: response.answers,
          feedback: response.feedback,
        })
        .catch(() => {})
    }
  }

  private ensureEventSubscription(agent: AgentApi): boolean {
    if (!agent.onEvent) return false
    if (this.subscribedAgent === agent && this.unsubEvents) return true
    this.unsubEvents?.()
    this.subscribedAgent = agent
    this.unsubEvents = agent.onEvent((ev) => this.handleEvent(ev))
    return true
  }

  private handleEvent(ev: AgentEvent): void {
    const a = [...this.active.values()].find(
      (entry) => entry.agentThread === ev.threadId && (!ev.runId || !entry.runId || entry.runId === ev.runId),
    )
    if (!a) {
      const starting = [...this.active.values()].some((entry) => !entry.agentThread)
      if (starting && this.earlyEvents.length < MAX_EARLY_EVENTS) this.earlyEvents.push(ev)
      return
    }
    a.lastEventAt = Date.now()
    if (ev.type === 'item') {
      if (ev.item.kind === 'request') a.waitingOnUser = ev.item.status === 'pending'
      this.host.commit(a.projectId, (b) => upsertReplyItem(b, a.threadId, a.replyId, ev.item, ev.mode ?? 'upsert'))
      return
    }
    if (ev.type === 'usage') {
      this.host.commit(a.projectId, (b) => updateReplyUsage(b, a.threadId, a.replyId, ev.usage, ev.model))
      return
    }
    if (ev.type === 'file_change') {
      if (ev.file) {
        a.changedFiles.add(ev.file)
        this.host.commit(a.projectId, (b) => recordReplyFileChange(b, a.threadId, a.replyId, ev.file))
      }
      return
    }
    if (ev.type === 'completed') {
      const files = [...new Set([...a.changedFiles, ...(ev.changedFiles ?? [])])]
      this.finish(a, ev.text, undefined, ev.sessionId, ev.provider ?? a.provider, {
        providerMessageId: ev.providerMessageId,
        providerTurnId: ev.providerTurnId,
        changedFiles: files,
        usage: ev.usage,
        model: ev.model,
        finishedAt: ev.finishedAt,
      })
      return
    }
    if (ev.type === 'failed') {
      this.finish(a, undefined, ev.error || 'The agent run failed.', ev.sessionId, a.provider)
      return
    }
    if (ev.type === 'cancelled') {
      this.active.delete(a.replyId)
      if (a.isWriter) this.releaseWriter(a.projectId, a.replyId)
      this.releaseFiles(a.replyId)
      this.host.commit(a.projectId, (b) => cancelReply(b, a.threadId, a.replyId))
    }
  }

  /** Replays the events that came for `entry` before its start call returned; drops the rest once nothing is starting. */
  private replayEarlyEvents(entry?: Active): void {
    const early = this.earlyEvents
    this.earlyEvents = []
    const starting = [...this.active.values()].some((e) => !e.agentThread)
    for (const ev of early) {
      if (entry && ev.threadId === entry.agentThread) this.handleEvent(ev)
      else if (starting) this.earlyEvents.push(ev)
    }
  }

  private releaseWriter(projectId: string, replyId: string): void {
    if (this.activeWriters.get(projectId) !== replyId) return
    this.activeWriters.delete(projectId)
    const q = this.writeQueue.get(projectId)
    const next = q?.shift()
    if (q && !q.length) this.writeQueue.delete(projectId)
    next?.run()
  }

  /** Lockable (binary Office) files the user's message for this reply references. */
  private lockPathsFor(projectId: string, threadId: string, replyId: string): string[] {
    const board = this.host.board(projectId)
    const t = board && cardOf(board, threadId)
    if (!board || !t || !isThreadCard(t)) return []
    const msgs = threadPropsOf(t).messages
    const ask = msgs[msgs.findIndex((m) => m.id === replyId) - 1]
    const codebasePath = this.host.codebasePath(projectId)
    const paths = (ask?.refs ?? []).flatMap((r) => {
      if (r.kind === 'drawing') return []
      const p = lockableFileOf(cardOf(board, r.id), codebasePath, (k) => getCardCore(k))
      return p ? [p.toLowerCase()] : []
    })
    return [...new Set(paths)]
  }

  /** Free the files a turn held and start any turns that were waiting on them. */
  private releaseFiles(replyId: string): void {
    let freed = false
    for (const [p, holder] of this.fileLocks) {
      if (holder === replyId) {
        this.fileLocks.delete(p)
        freed = true
      }
    }
    if (!freed || !this.fileWaiters.length) return
    const waiting = this.fileWaiters
    this.fileWaiters = []
    for (const w of waiting) w.run()
  }

  /** Reply waiting for another turn to finish with a file it references (for tests and UI). */
  isWaitingForFile(replyId: string): boolean {
    return this.fileWaiters.some((w) => w.replyId === replyId)
  }

  private async enqueueStart(projectId: string, threadId: string, replyId: string): Promise<void> {
    // Office files can't be merged: a turn that references one that another running turn is editing waits for it.
    const paths = this.lockPathsFor(projectId, threadId, replyId)
    if (paths.some((p) => (this.fileLocks.get(p) ?? replyId) !== replyId)) {
      this.fileWaiters.push({ replyId, paths, run: () => void this.enqueueStart(projectId, threadId, replyId) })
      return
    }
    for (const p of paths) this.fileLocks.set(p, replyId)
    const planDir = this.host.codebasePath(projectId) ?? ''
    const isWriter = Boolean(planDir)
    if (isWriter && this.activeWriters.has(projectId) && !this.parentWaitsOn(projectId, threadId)) {
      const q = this.writeQueue.get(projectId) ?? []
      q.push({ replyId, run: () => void this.start(projectId, threadId, replyId) })
      this.writeQueue.set(projectId, q)
      return
    }
    await this.start(projectId, threadId, replyId)
  }

  private async resolveRefPaths(
    projectId: string,
    board: Board,
    refs: MessageRef[] | undefined,
  ): Promise<ResolvedRef[] | undefined> {
    if (!refs?.length) return undefined
    const out: ResolvedRef[] = []
    for (const ref of refs) {
      if (ref.kind === 'drawing') {
        const absPath = ref.asset ? await this.host.assetAbsPath?.(projectId, ref.asset).catch(() => undefined) : undefined
        out.push({ ...ref, ...(absPath ? { absPath } : {}) })
      } else {
        const card = cardOf(board, ref.id)
        const ck = card ? card.kind : refCardKind(ref)
        let absPath: string | undefined
        // An image with marks drawn on it also goes as a copy with the marks (made by the UI when it was sent).
        const markedPath = ref.marked ? await this.host.assetAbsPath?.(projectId, ref.marked).catch(() => undefined) : undefined
        const marked = markedPath ? { markedPath } : {}
        if (card && isFileBacked(card)) {
          absPath = cardAbsPath(card, this.host.codebasePath(projectId))
          if (absPath) {
            out.push({ ...ref, absPath, file: true, ...marked })
            continue
          }
        }
        if (card?.asset) {
          absPath = await this.host.assetAbsPath?.(projectId, card.asset).catch(() => undefined)
        } else if (card && ck === 'html') {
          const ctx = await this.host.readElementContext?.(projectId, card.id).catch(() => undefined)
          absPath = ctx?.absPath
        }
        out.push({ ...ref, ...(absPath ? { absPath } : {}), ...marked })
      }
    }
    return out
  }

  private async start(projectId: string, threadId: string, replyId: string): Promise<void> {
    const agent = this.host.agent()
    const board = this.host.board(projectId)
    const t = board && cardOf(board, threadId)
    if (!board || !t || !isThreadCard(t)) return this.releaseFiles(replyId)
    const tp = threadPropsOf(t)
    const connection = this.connectionFor(tp)
    const idx = tp.messages.findIndex((m) => m.id === replyId)
    const ask = tp.messages[idx - 1]
    if (idx < 0 || !ask || ask.role !== 'user') return this.releaseFiles(replyId)
    if (!agent || !connection) {
      this.releaseFiles(replyId)
      const why = tp.agentConnection
        ? `This thread runs on ${tp.agentConnection.provider}, which has no connection. Add it in Settings, then retry.`
        : 'Add an agent connection first, then retry.'
      this.host.commit(projectId, (b) => failReply(b, threadId, replyId, why))
      return
    }

    const planDir = this.host.codebasePath(projectId) ?? ''
    const readOnly = !planDir
    // A task its waiting parent let run alongside it (see parentWaitsOn) doesn't take the parent's writer slot.
    const isWriter = !readOnly && !this.activeWriters.has(projectId)
    if (isWriter) this.activeWriters.set(projectId, replyId)

    const hasEvents = this.ensureEventSubscription(agent)
    const fresh = !tp.agentThread
    const entry: Active = {
      projectId,
      threadId,
      replyId,
      agentThread: '',
      provider: connection.provider,
      isWriter,
      lastEventAt: Date.now(),
      waitingOnUser: false,
      changedFiles: new Set(),
    }
    // Registered before the awaits below, so a Stop while forking or reading refs cancels the turn before it starts.
    this.active.set(replyId, entry)
    const stopped = () => this.active.get(replyId) !== entry

    try {
      // Attempt native provider fork on the first turn of a forked thread.
      let forkedSessionId: string | undefined = tp.agentSession
      let legacyForkContext: string | undefined
      if (fresh && tp.forkOf && !forkedSessionId) {
        const parentCard = cardOf(board, tp.forkOf.threadId)
        const parentTp = parentCard && isThreadCard(parentCard) ? threadPropsOf(parentCard) : undefined
        const parentSession = parentTp?.agentSession
        const parentProvider = parentTp?.agentProvider
        const canNativeFork =
          Boolean(agent.fork && parentSession) && (!parentProvider || parentProvider === connection.provider)
        if (canNativeFork && parentSession) {
          try {
            const res = await agent.fork!({
              provider: connection.provider,
              sessionId: parentSession,
              upToMessageId: tp.forkOf.providerMessageId,
              lastTurnId: tp.forkOf.providerTurnId,
              planDir,
              readOnly,
              connection,
              projectId,
              cardThreadId: threadId,
            })
            if (res?.sessionId) {
              forkedSessionId = res.sessionId
              this.host.commit(projectId, (b) =>
                patchThreadProps(b, threadId, (cur) => ({
                  ...cur,
                  agentSession: res.sessionId,
                  agentProvider: connection.provider,
                })),
              )
            }
          } catch {
            // Fall back to legacy context snippet if native fork is unsupported or session was pruned.
          }
          if (stopped()) return
        }
        if (!forkedSessionId) {
          const earlier = settled(tp.messages.slice(0, idx - 1))
          const fallback = [tp.context, earlier.length ? transcript(earlier) : ''].filter(Boolean).join('\n\n')
          if (fallback) legacyForkContext = fallback
        }
      } else if (fresh && !forkedSessionId) {
        // If a non-forked thread has pre-existing settled messages (e.g. imported), keep minimal fallback only if needed.
        const earlier = settled(tp.messages.slice(0, idx - 1))
        if (earlier.length) legacyForkContext = transcript(earlier)
      }

      // Explicit composer references only (subcards are never injected into the prompt).
      const resolvedRefs = await this.resolveRefPaths(projectId, board, ask.refs)
      if (stopped()) return
      const message = formatUserTurnMessage({
        message: ask.text,
        refs: resolvedRefs,
        quote: ask.quote,
        legacyForkContext,
      })

      // The device this thread drives: the latest device card referenced in it, as that card shows it now.
      const lastDeviceRef = [...tp.messages.slice(0, idx)].reverse().flatMap((m) => [...(m.refs ?? [])].reverse()).find((r) => r.device)
      const device = lastDeviceRef ? (deviceRefOf(cardOf(board, lastDeviceRef.id)) ?? lastDeviceRef.device ?? null) : null
      const started = tp.agentThread
        ? await agent.send({
            thread: tp.agentThread,
            sessionId: forkedSessionId,
            provider: tp.agentProvider ?? connection.provider,
            planDir,
            readOnly,
            message,
            connection,
            projectId,
            cardThreadId: threadId,
            device,
          })
        : await agent.start({
            requestId: replyId,
            planDir,
            readOnly,
            title: t.title,
            message,
            connection,
            projectId,
            cardThreadId: threadId,
            sessionId: forkedSessionId,
            provider: connection.provider,
            device,
          })
      // Stopped while the agent was starting: cancel() already released the turn, so stop the agent run too.
      if (stopped()) {
        void agent.cancel(started.threadId).catch(() => {})
        this.replayEarlyEvents()
        return
      }
      entry.agentThread = started.threadId
      entry.runId = started.runId
      if (started.threadId !== tp.agentThread || tp.agentProvider !== connection.provider) {
        this.host.commit(projectId, (b) =>
          patchThreadProps(b, threadId, (cur) => ({
            ...cur,
            agentThread: started.threadId,
            agentProvider: connection.provider,
          })),
        )
      }
      this.replayEarlyEvents(entry)
      if (this.active.has(replyId)) this.ensurePolling(hasEvents ? WATCHDOG_MS : POLL_MS)
    } catch (e) {
      if (stopped()) return
      this.active.delete(replyId)
      if (isWriter) this.releaseWriter(projectId, replyId)
      this.releaseFiles(replyId)
      this.replayEarlyEvents()
      this.host.commit(projectId, (b) => failReply(b, threadId, replyId, e instanceof Error ? e.message : String(e)))
    }
  }

  /**
   * A delegate_task "wait" task whose parent holds the project's writer slot: the parent is blocked in the tool call
   * waiting for it, so queued behind the parent it could never start.
   */
  private parentWaitsOn(projectId: string, threadId: string): boolean {
    const board = this.host.board(projectId)
    const task = board ? threadPropsOf(cardOf(board, threadId)).task : undefined
    if (!task || task.mode !== 'wait') return false
    const writer = this.activeWriters.get(projectId)
    return Boolean(writer && this.active.get(writer)?.threadId === task.parentId)
  }

  /** The connection a thread runs on: its own agent if it has one (a delegated task's target), else the current one. */
  private connectionFor(tp: ReturnType<typeof threadPropsOf>): Connection | undefined {
    const target = tp.agentConnection
    if (!target) return this.host.connection()
    const current = this.host.connection()
    const saved = this.host.connections?.() ?? []
    const base =
      (current?.provider === target.provider ? current : undefined) ??
      saved.find((c) => c.provider === target.provider && c.enabled !== false) ??
      saved.find((c) => c.provider === target.provider)
    if (!base) return undefined
    return { ...base, model: target.model || base.model, ...(target.effort !== undefined ? { effort: target.effort } : {}) }
  }

  private ensurePolling(intervalMs: number) {
    if (this.timer) return
    this.timer = setInterval(() => void this.poll(), intervalMs)
  }

  private async poll() {
    if (this.polling) return
    this.polling = true
    try {
      const agent = this.host.agent()
      for (const a of [...this.active.values()]) {
        if (!a.agentThread || !agent) continue
        if (!a.waitingOnUser && Date.now() - a.lastEventAt > QUIET_TIMEOUT_MS) {
          void agent.cancel(a.agentThread).catch(() => {})
          this.finish(a, undefined, 'The agent did nothing for 20 minutes, so it was stopped.')
          continue
        }
        let show: Show
        try {
          show = await agent.show({ thread: a.agentThread, messages: 4 })
        } catch {
          continue
        }
        if (!this.active.has(a.replyId)) continue
        const th = show.thread
        const mine = a.runId ? th.latestRunId === a.runId : true
        if ((th.status === 'completed' || th.status === 'idle') && mine) {
          const reply = [...show.messages].reverse().find((m) => m.role === 'assistant' && (!a.runId || !m.runId || m.runId === a.runId))
          this.finish(a, reply?.text ?? '', undefined, th.sessionId, a.provider)
        } else if (th.status === 'failed' && mine) {
          this.finish(a, undefined, 'The agent run failed.', th.sessionId, a.provider)
        } else if ((th.status === 'interrupted' || th.status === 'cancelled') && mine) {
          this.active.delete(a.replyId)
          if (a.isWriter) this.releaseWriter(a.projectId, a.replyId)
          this.releaseFiles(a.replyId)
          this.host.commit(a.projectId, (b) => cancelReply(b, a.threadId, a.replyId))
        }
      }
      if (!this.active.size && this.timer) {
        clearInterval(this.timer)
        this.timer = undefined
      }
    } finally {
      this.polling = false
    }
  }

  private finish(
    a: Active,
    raw?: string,
    error?: string,
    sessionId?: string,
    provider?: ProviderKind,
    meta?: {
      providerMessageId?: string
      providerTurnId?: string
      changedFiles?: string[]
      usage?: TurnUsage
      model?: string
      finishedAt?: number
    },
  ) {
    if (!this.active.has(a.replyId)) return
    this.active.delete(a.replyId)
    if (a.isWriter) this.releaseWriter(a.projectId, a.replyId)
    this.releaseFiles(a.replyId)
    let writtenHtml: { id: string; html: string } | undefined
    this.host.commit(a.projectId, (b) => {
      let next: Board
      if (error) {
        next = failReply(b, a.threadId, a.replyId, error)
      } else {
        const res = finishReplyDetailed(b, a.threadId, a.replyId, raw ?? '', Date.now(), meta)
        next = res.board
        writtenHtml = res.writtenHtml
      }
      if (sessionId || provider) {
        return patchThreadProps(next, a.threadId, (cur) => ({
          ...cur,
          ...(sessionId ? { agentSession: sessionId } : {}),
          ...(provider ? { agentProvider: provider } : {}),
        }))
      }
      return next
    })
    if (writtenHtml) {
      void this.host.writeElementHtml?.(a.projectId, writtenHtml.id, writtenHtml.html).catch(() => {})
    }
  }
}
