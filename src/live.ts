// Runs planner turns against the globally active agent connection (Codex, Claude Code, or Google Antigravity).
import { activeConnectionOf, newProject } from './model.ts'
import { currentTarget, readRoute, requestChain, waitingForContext, workContext } from './routing.ts'
import type { Area, Connection, FeedItem, Project, ProviderKind, ThreadRef, Workspace } from './model.ts'
import { applyReply, loadPlan, parseReply, turnPrompt } from './lead.ts'
import { connectInFile, readmeOf, treeFromFiles } from './planfs.ts'
import { buildReview, dependencyPaths, readAnnotations, unchangedDraft, unresolved } from './review.ts'
import type { PlanFile, PlanStore } from './planfs.ts'

// ─── Agent bridge ────────────────────────────────────────────────────────────

export type ProviderModel = {
  id: string
  name: string
  isDefault?: boolean
}

export type ProviderStatus = {
  id: ProviderKind
  label: string
  installed: boolean
  command: string
  defaultModel: string
  models: string[]
  modelOptions?: ProviderModel[]
  live?: boolean
}

export type DetectResult = {
  mode: 'live' | 'fake'
  providers: ProviderStatus[]
  lastConnection?: Connection | null
}

export type ShowMessage = { role: 'user' | 'assistant' | string; runId?: string; text: string }
export type Show = {
  thread: {
    threadId: string
    status: string
    latestRunId?: string | null
    activeRunId?: string | null
    runCount?: number
  }
  messages: ShowMessage[]
}

export type Started = { threadId: string; runId?: string }

export interface Bridge {
  connect(connection: Connection): Promise<ProviderStatus>
  cancelConnect(): Promise<void>
  detect(): Promise<DetectResult>
  start(a: { planDir: string; title: string; message: string; connection: Connection }): Promise<Started>
  send(a: { thread: string; planDir: string; runs?: number; message: string; connection: Connection }): Promise<Started>
  cancel(thread: string): Promise<unknown>
  show(a: { thread: string; messages?: number }): Promise<Show>
  plan: PlanStore
}

type Raw = { call: (op: string, args?: unknown) => Promise<{ ok: true; value: unknown } | { ok: false; error: string }> }

export function bridge(): Bridge | undefined {
  const raw = (globalThis as { agent?: Raw }).agent
  if (!raw) return undefined
  const call = async <T,>(op: string, args?: unknown): Promise<T> => {
    const r = await raw.call(op, args)
    if (!r.ok) throw new Error(r.error)
    return r.value as T
  }
  return {
    detect: () => call('detect'),
    connect: connection => call('connect', { connection }),
    cancelConnect: () => call('cancelConnect'),
    start: (a) => call('start', a),
    send: (a) => call('send', a),
    cancel: thread => call('cancel', { thread }),
    show: (a) => call('show', a),
    plan: planStore()!,
  }
}

type PlanRaw = Raw & { onChanged: (fn: (project: string) => void) => () => void }
const planRaw = () => (globalThis as { plan?: PlanRaw }).plan

export function planStore(): PlanStore | undefined {
  const raw = planRaw()
  if (!raw) return undefined
  const call = async <T,>(op: string, args?: unknown): Promise<T> => {
    const r = await raw.call(op, args)
    if (!r.ok) throw new Error(r.error)
    return r.value as T
  }
  return {
    init: (project, files) => call('init', { project, files }),
    read: (project) => call('read', { project }),
    write: (project, path, data) => call('write', { project, path, ...data }),
    snapshot: (project, message) => call('snapshot', { project, message }),
    readAt: (project, commit) => call('readAt', { project, commit }),
    restore: (project, commit) => call('restore', { project, commit }),
    prepareDraft: (project, message, work, inherit, round) => call('prepareDraft', { project, message, work, inherit, round }),
    readDraft: (project, work) => call('readDraft', { project, work }),
    applyReview: (project, base, edits, depends) => call('applyReview', { project, base, edits, depends }),
    watch: (project) => call('watch', { project }),
  }
}

export const onPlanChanged = (fn: (project: string) => void) => planRaw()?.onChanged(fn) ?? (() => undefined)

// ─── Reading runs ───────────────────────────────────────────────────────────

export const ordinalOf = (runId?: string | null) => {
  const m = runId ? /ordinal:(\d+)$/.exec(runId) : null
  return m ? Number(m[1]) : undefined
}

export type RunState = { state: 'queued' | 'running' | 'done' | 'failed'; reply?: string; status: string }

export function runState(show: Show, n: number): RunState {
  const t = show.thread
  const latest = ordinalOf(t.latestRunId) ?? 0
  const active = ordinalOf(t.activeRunId)
  const replies = show.messages.filter((m) => m.role === 'assistant' && ordinalOf(m.runId) === n)
  const reply = replies.map((m) => m.text).join('\n\n').trim() || undefined
  if (!latest && t.status === 'failed') return { state: 'failed', status: 'interrupted' }
  if (latest < n) return { state: 'queued', status: t.status }
  if (active === n || (latest === n && /^(running|starting|preparing|queued)$/.test(t.status))) return { state: 'running', reply, status: t.status }
  if (latest === n && /^(failed|interrupted|cancelled|rolled_back)$/.test(t.status)) return { state: 'failed', reply, status: t.status }
  return { state: 'done', reply, status: t.status }
}

// ─── State updates (pure) ───────────────────────────────────────────────────

const clone = <T,>(x: T): T => structuredClone(x)

export function beginPlanner(title: string, now = Date.now()): Project {
  const project = newProject(title)
  project.live = { linkedAt: now }
  return project
}

const ref = (s: Started): ThreadRef => ({ id: s.threadId, runs: ordinalOf(s.runId) ?? 1, seen: 0 })

export function leadStarted(p: Project, s: Started, now: number): Project {
  const out = clone(p)
  out.live!.lead = ref(s)
  out.live!.lead.checked = now
  return out
}

export function planReady(p: Project, dir: string, files: PlanFile[], now: number): Project {
  const out = clone(p)
  out.live!.planDir = dir
  return loadPlan(out, files, now)
}

export function turnSent(p: Project, feedId: string, run: number, snap?: string, draftRun = false): Project {
  const out = clone(p)
  const f = out.feed.find((x) => x.id === feedId)
  if (!f) return p
  f.leadRun = run
  f.snap = snap
  if (draftRun) f.draftRun = true
  f.text = draftRun ? 'Exploring the tree and preparing a proposal…' : 'Working…'
  out.live!.lead!.runs = Math.max(out.live!.lead!.runs, run)
  return out
}

export function finishedRuns(p: Project, show: Show) {
  return p.feed
    .filter((f) => f.pending !== undefined && f.leadRun !== undefined && (f.worker ?? p.live?.lead?.id) === show.thread.threadId)
    .map((f) => ({ f, r: runState(show, f.leadRun!) }))
    .filter(({ r }) => r.state === 'done' || r.state === 'failed')
}

type FinishedTurn = { id: string; before?: PlanFile[]; after: PlanFile[]; draft?: PlanFile[] }

export function leadShown(p: Project, show: Show, now: number, files: FinishedTurn[]): Project {
  if (!p.live) return p
  let out = clone(p)
  if (out.live?.lead && out.live.lead.id === show.thread.threadId) {
    out.live.lead.checked = now
    out.live.lead.status = show.thread.status
  }
  const done = finishedRuns(out, show)
  for (const { f, r } of done) {
    const got = files.find((x) => x.id === f.id)
    if (!got) continue
    const before: Area[] = got.before ? treeFromFiles(got.before, out.areas, now).areas : out.areas
    if (!f.worker) out = loadPlan(out, got.after, now)
    if (r.state === 'failed') {
      const item = out.feed.find((x) => x.id === f.id)!
      delete item.pending
      item.text = r.reply || 'The planner was interrupted. Send the message again to retry.'
      const previous = out.feed.find((x) => x.id === f.answering)
      if (previous?.turn?.conflict) delete previous.turn.conflict.answered
    } else if (f.draftRun && got.draft && got.before && f.snap) {
      const item = out.feed.find(x => x.id === f.id)!
      delete item.pending
      try {
        const annotations = readAnnotations(r.reply ?? '')
        const reply = parseReply(annotations.reply)
        if (reply.ask) annotations.conflicts.push({ node: reply.node ?? f.here ?? '.', ...reply.ask })
        if (annotations.answer && !annotations.verdict && !annotations.conflicts.length && !annotations.steps.length && !annotations.details.size) {
          const inherited = out.feed.find(x => x.id === f.inheritedFrom)?.turn?.review
          if (!reply.reply || !unchangedDraft(got.before, got.draft, inherited)) throw new Error('Expected an answer with no new edits.')
          item.text = reply.reply
          item.turn = { kind: 'answer', node: reply.node ?? f.here, reply: reply.reply, changes: [] }
          continue
        }
        const review = buildReview(f.snap, got.before, got.draft, annotations)
        const proposal = review.edits.length > 0 || review.conflicts.length > 0
        item.text = reply.reply || (proposal ? 'Ready to review.' : 'No changes proposed.')
        item.turn = { kind: 'work', node: reply.node ?? f.here, reply: item.text, changes: [], ...(proposal ? { review } : {}) }
        if (proposal || f.revises || f.continuation?.kind === 'steer') {
          for (const parent of requestChain(out.feed, item).slice(0, -1)) {
            const previous = parent.turn?.review
            if (previous && ['ready', 'stale'].includes(previous.status)) previous.status = 'superseded'
          }
        }
      } catch (error) {
        const previous = out.feed.find(x => x.id === f.answering)?.turn?.conflict
        if (previous) delete previous.answered
        item.text = 'Could not read the proposal. ' + (error instanceof Error ? error.message : String(error)) + ' The saved tree is unchanged.'
      }
    } else {
      out = applyReply(out, f.id, r.reply?.trim() || 'The planner finished without a reply.', before)
    }
  }
  return out
}

// ─── The runner ─────────────────────────────────────────────────────────────

const POLL_MS = 1_500
type Job = { key: string; run: (b: Bridge) => Promise<(p: Project) => Project> }
const unsent = (p: Project) => p.feed.filter((f) => f.role === 'lead' && f.pending !== undefined && f.leadRun === undefined)
export function jobsFor(p: Project, connection: Connection | undefined, now: number): Job[] {
  const live = p.live
  if (!live) return []
  const jobs: Job[] = []
  const active = p.feed.filter(f => f.pending !== undefined && f.leadRun !== undefined)
  // A pending turn from older versions can still own the shared project folder.
  const legacy = active.some(f => !f.worker)
  const next = !legacy && unsent(p).find(f => (connection || f.applies || f.relationship) && !waitingForContext(p, f))
  const dir = live.planDir
  if (!dir) {
    jobs.push({
      key: `${p.id}:plan`,
      run: async (b) => {
        const { dir } = await b.plan.init(p.id)
        const files = await b.plan.read(p.id)
        return (x) => planReady(x, dir, files, Date.now())
      },
    })
    return jobs
  }
  const missing = (p.trees ?? []).filter((t) => !p.areas.some((a) => a.id === t.id))
  if (!legacy && missing.length) {
    // The runner owns plan writes, so creating a sidebar tree during a turn survives rollback.
    return [{
      key: `${p.id}:roots`,
      run: async (b) => {
        const existing = new Set((await b.plan.read(p.id)).map((f) => f.path))
        for (const t of missing) {
          const path = readmeOf(t.id)
          if (!existing.has(path)) await b.plan.write(p.id, path, { text: `# ${t.name}\n` })
        }
        const files = await b.plan.read(p.id)
        return (project) => loadPlan(project, files, Date.now())
      },
    }]
  }
  if (next) {
    jobs.push({
      key: `${p.id}:turn:${next.id}`,
      run: async (b) => {
        if (next.applies) {
          const review = p.feed.find(x => x.id === next.applies)?.turn?.review
          const allowed = review && review.status === 'ready' && !review.conflicts.length && review.edits.length
          const status = allowed ? await b.plan.applyReview(p.id, review.base, review.edits.map(({ path, text }) => ({ path, text })),
            dependencyPaths(await b.plan.readAt(p.id, review.base), await b.plan.read(p.id), review)) : undefined
          const files = await b.plan.read(p.id)
          return project => {
            const out = loadPlan(project, files)
            const source = out.feed.find(x => x.id === next.applies)?.turn?.review
            if (source && status) source.status = status
            const item = out.feed.find(x => x.id === next.id)!
            delete item.pending
            item.text = status === 'applied' ? 'Changes applied.' : status === 'stale' ? 'The tree changed. Refresh the proposal before applying it.' : 'This proposal needs review.'
            return out
          }
        }
        if (next.relationship && next.here) {
          const files = await b.plan.read(p.id)
          const current = loadPlan(p, files)
          const { to, reason } = next.relationship
          const path = readmeOf(next.here)
          const source = files.find((f) => f.path === path)
          const target = current.areas.find((a) => a.id === to)
          if (!source || !target) return (x) => applyReply(x, next.id, 'One of these nodes no longer exists.', x.areas)
          await b.plan.write(p.id, path, { text: connectInFile(source.text, to, reason) })
          const updated = await b.plan.read(p.id)
          await b.plan.snapshot(p.id, 'Define relationship: ' + reason)
          return (x) => applyReply(loadPlan(x, updated), next.id, `Saved the relationship.\n@node ${next.here}`, current.areas)
        }
        if (!connection) throw new Error('Add an agent connection first.')
        const source = p.feed.find(x => x.id === next.revises)?.turn?.review
        if (next.revises && (!source || unresolved(source) || !['ready', 'stale'].includes(source.status))) {
          return project => applyReply(project, next.id, 'Resolve each conflict first.', project.areas)
        }
        const prior = next.continuation && currentTarget(p.feed, next.continuation.target, next)
        if (prior && next.continuation && prior.id !== next.continuation.target) {
          const continuation = { ...next.continuation, target: prior.id }
          return project => ({ ...project, feed: project.feed.map(f => f.id === next.id ? { ...f, continuation } : f) })
        }
        const lineage = requestChain(p.feed, prior)
        const redirected = lineage.filter(f => f.pending !== undefined)
        if (next.continuation?.kind === 'steer' && redirected.length) {
          for (const f of redirected) if (f.worker && f.leadRun !== undefined) await b.cancel(f.worker)
          const ids = new Set(redirected.map(f => f.id))
          return project => ({
            ...project, feed: project.feed.map(f => ids.has(f.id) ? {
              ...f, pending: undefined, redirectedTo: next.id, text: 'Continued with your correction.',
            } : f),
          })
        }
        const previousItem = lineage.filter(f => f.turn?.review).at(-1)
        const previous = previousItem?.turn?.review
        const inherit = previous?.status === 'ready' ? previous : undefined
        const round = next.continuation ? 2 : 1
        const draft = await b.plan.prepareDraft(p.id, 'Plan: ' + (next.message ?? '').slice(0, 120), next.id, inherit, round)
        const current = loadPlan(p, draft.files)
        const message = [turnPrompt(current, next, draft.dir, true), workContext(current, next)].filter(Boolean).join('\n')
        const args = { planDir: draft.dir, message, connection, requestId: [p.id, next.id, round].join('/') }
        const started = next.worker
          ? await b.send({ ...args, thread: next.worker, runs: 1 })
          : await b.start({ ...args, title: next.message?.slice(0, 80) || p.name })
        return project => {
          const out = clone(project)
          const item = out.feed.find(f => f.id === next.id)!
          item.worker = started.threadId
          item.leadRun = ordinalOf(started.runId) ?? (next.worker ? 2 : 1)
          item.checked = now
          item.snap = draft.base
          item.inheritedFrom = draft.inherited ? previousItem?.id : undefined
          item.draftRun = true
          item.text = item.continuation ? 'Updating the proposal with your follow-up…' :
            item.candidates?.length ? 'Checking related work and planning…' : 'Exploring the tree and preparing a proposal…'
          return out
        }
      },
    })
  }
  const due = active.filter(f => (f.checked ?? live.lead?.checked ?? 0) + POLL_MS <= now)
    .sort((a, b) => (a.checked ?? 0) - (b.checked ?? 0))
  for (const f of due) {
    const thread = f.worker ?? live.lead?.id
    if (!thread) continue
    jobs.push({
      key: p.id + ':show:' + f.id,
      run: async b => {
        const show = await b.show({ thread, messages: 12 })
        const r = runState(show, f.leadRun!)
        if (r.state === 'running' || r.state === 'queued') {
          return project => ({ ...project, feed: project.feed.map(x => x.id === f.id ? { ...x, checked: now } : x) })
        }
        let route: FeedItem['continuation']
        try { route = r.state === 'done' ? readRoute(r.reply ?? '', f) : undefined }
        catch (err) {
          return project => ({ ...project, feed: project.feed.map(x => x.id === f.id ? { ...x, pending: undefined, text: String(err) } : x) })
        }
        if (route) {
          const decision = route
          return project => {
            const out = clone(project)
            const item = out.feed.find(x => x.id === f.id)!
            if (item.pending === undefined) return project
            const target = currentTarget(out.feed, decision.target, item)
            if (!target) return project
            item.continuation = { ...decision, target: target.id }
            delete item.leadRun
            item.text = decision.kind === 'queue' ? 'Queued after “' + target.message + '”' : 'Steering “' + target.message + '”'
            return out
          }
        }
        const before = f.snap ? await b.plan.readAt(p.id, f.snap) : undefined
        if (!f.draftRun && f.snap && (r.state === 'failed' || parseReply(r.reply ?? '').ask)) await b.plan.restore(p.id, f.snap)
        const draft = f.draftRun && r.state === 'done' ? await b.plan.readDraft(p.id, f.worker ? f.id : undefined) : undefined
        const after = f.worker ? [] : await b.plan.read(p.id)
        return project => leadShown(project, show, now, [{ id: f.id, before, after, draft }])
      },
    })
  }
  return jobs
}

export class Runner {
  private busy = new Set<string>()
  private failed = new Map<string, number>()
  private b: Bridge
  private apply: (projectId: string, fn: (p: Project) => Project) => void
  private onError: (projectId: string, message: string) => void
  constructor(b: Bridge, apply: (projectId: string, fn: (p: Project) => Project) => void, onError: (projectId: string, message: string) => void = () => undefined) {
    this.b = b
    this.apply = apply
    this.onError = onError
  }
  tick(ws: Workspace, paused: ReadonlySet<string>) {
    const now = Date.now()
    const connection = activeConnectionOf(ws)
    for (const p of ws.projects) {
      for (const job of jobsFor(p, paused.has(p.id) ? undefined : connection, now)) {
        if (this.busy.has(p.id) || (this.failed.get(job.key) ?? 0) > now) continue
        this.busy.add(p.id)
        job
          .run(this.b)
          .then((fn) => {
            this.failed.delete(job.key)
            this.apply(p.id, fn)
          })
          .catch((e: Error) => {
            this.failed.set(job.key, Date.now() + 10_000)
            this.onError(p.id, e.message)
          })
          .finally(() => setTimeout(() => this.busy.delete(p.id), 300))
      }
    }
  }
}
