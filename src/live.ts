// Runs planner turns against the globally active agent connection (Codex, Claude Code, or Google Antigravity).
import { activeConnectionOf, event, newProject } from './model.ts'
import type { Area, Connection, Project, ProviderKind, ThreadRef, Workspace } from './model.ts'
import { LEAD_ROLE, applyReply, defaultVocab, loadPlan, normalizeKinds, parseReply, turnPrompt } from './lead.ts'
import { PLAN_FORMAT, ROOT, filesFromAreas, treeFromFiles } from './planfs.ts'
import { checkReviewedTree, nextBranch, parseSplits, splitPrompt } from './guided.ts'
import type { GuidedSetup } from './guided.ts'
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
  detect(opts?: { refresh?: boolean }): Promise<DetectResult>
  pickFolder(): Promise<{ folder: string }>
  start(a: { root: string; planDir: string; title: string; message: string; connection: Connection }): Promise<Started>
  send(a: { thread: string; root: string; planDir: string; runs?: number; message: string; connection: Connection }): Promise<Started>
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
    detect: (opts) => call('detect', opts ?? {}),
    pickFolder: () => call('pickFolder'),
    start: (a) => call('start', a),
    send: (a) => call('send', a),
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
    watch: (project) => call('watch', { project }),
  }
}

export const onPlanChanged = (fn: (project: string) => void) => planRaw()?.onChanged(fn) ?? (() => undefined)

// ─── Prompts ────────────────────────────────────────────────────────────────

function setupPrompt(p: Project, dir: string) {
  const setup = p.live?.setup
  if (!setup) {
    return [
      LEAD_ROLE,
      '',
      `Read the folder and write its plan into ${dir}. Replace anything already in the folder.`,
      'Every node, the root included, is a title and 3 to 8 short bullets on what it holds and does.',
      '',
      PLAN_FORMAT,
    ].join('\n')
  }
  return [LEAD_ROLE, splitPrompt(setup.guide, setup.kind, dir), setup.guide.writing && PLAN_FORMAT].filter(Boolean).join('\n\n')
}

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
  if (latest < n) return { state: 'queued', status: t.status }
  if (active === n || (latest === n && /^(running|starting|preparing|queued)$/.test(t.status))) return { state: 'running', reply, status: t.status }
  if (latest === n && /^(failed|interrupted|cancelled|rolled_back)$/.test(t.status)) return { state: 'failed', reply, status: t.status }
  return { state: 'done', reply, status: t.status }
}

// ─── State updates (pure) ───────────────────────────────────────────────────

const clone = <T,>(x: T): T => structuredClone(x)

export function beginPlanner(opts: { title: string; root?: string; about: string }, color: number, now = Date.now()): Project {
  const root = (opts.root ?? '').trim()
  const kind: 'repo' | 'idea' = root ? 'repo' : 'idea'
  const out = newProject(opts.title, color, defaultVocab, now)
  out.live = {
    root,
    title: opts.title,
    map: 'start',
    linkedAt: now,
    setup: { kind, guide: { about: opts.about, nodes: [{ id: ROOT, name: opts.title }], reviewed: [] } },
  }
  out.areas[0].summary = opts.about
  return out
}

export function remap(p: Project): Project {
  if (!p.live) return p
  return { ...p, live: { ...p.live, map: 'start', mapRun: undefined } }
}

const ref = (s: Started): ThreadRef => ({ id: s.threadId, runs: ordinalOf(s.runId) ?? 1, seen: 0 })

export function leadStarted(p: Project, s: Started, now: number): Project {
  const out = clone(p)
  out.live!.lead = ref(s)
  out.live!.lead.checked = now
  return out
}

export function leadSent(p: Project, s: Started): number {
  return ordinalOf(s.runId) ?? (p.live?.lead?.runs ?? 0) + 1
}

export function mapAsked(p: Project, run: number, snap?: string): Project {
  const out = clone(p)
  out.live!.map = 'reading'
  out.live!.mapRun = run
  out.live!.mapSnap = snap
  out.live!.lead!.runs = Math.max(out.live!.lead!.runs, run)
  return out
}

export function planReady(p: Project, dir: string, files: PlanFile[], ids: Map<string, string> | undefined, now: number): Project {
  let out = clone(p)
  out.live!.planDir = dir
  if (ids?.size) {
    const to = (id?: string) => (id ? (ids.get(id) ?? id) : id)
    for (const f of out.feed) {
      f.here = to(f.here)
      f.area = to(f.area)
      if (f.turn) f.turn.node = to(f.turn.node)
    }
    out.areas = out.areas.map((a) => ({ ...a, id: to(a.id)!, parent: to(a.parent) }))
  }
  return loadPlan(out, files, now)
}

export function turnSent(p: Project, feedId: string, run: number, snap?: string): Project {
  const out = clone(p)
  const f = out.feed.find((x) => x.id === feedId)
  if (!f) return p
  f.leadRun = run
  f.snap = snap
  f.text = 'Working…'
  out.live!.lead!.runs = Math.max(out.live!.lead!.runs, run)
  return out
}

export function finishedRuns(p: Project, show: Show) {
  const mr = p.live?.map === 'reading' && p.live.mapRun ? runState(show, p.live.mapRun) : undefined
  const map = mr && (mr.state === 'done' || mr.state === 'failed') ? mr : undefined
  const turns = p.feed
    .filter((f) => f.pending !== undefined && f.leadRun !== undefined)
    .map((f) => ({ f, r: runState(show, f.leadRun!) }))
    .filter(({ r }) => r.state === 'done' || r.state === 'failed')
  return { map, turns }
}

export type Finished = { map?: PlanFile[]; mapError?: string; turns: { id: string; before?: PlanFile[]; after: PlanFile[] }[] }

function guidedError(guide: GuidedSetup, run: RunState, files: PlanFile[]) {
  if (run.state === 'failed') return run.reply || 'The lead’s turn ' + run.status + '.'
  if (guide.writing) return checkReviewedTree(guide, files)
  if (!parseSplits(run.reply ?? '')) return 'The lead returned an incomplete split. Ask it to try again.'
}

function finishSetup(p: Project, run: RunState, files: PlanFile[], now: number, mapError?: string): Project {
  const guide = p.live!.setup?.guide
  const text = run.reply ?? ''
  if (!guide) {
    const out = loadPlan(p, files, now)
    out.live!.map = out.areas.some((a) => a.parent === ROOT) ? 'done' : 'failed'
    return out
  }
  const error = mapError || guidedError(guide, run, files)
  if (error) {
    guide.error = error
    p.live!.map = 'failed'
    return p
  }
  delete guide.error
  if (guide.writing) {
    const out = loadPlan(p, files, now)
    out.live!.map = 'done'
    event(out, now, 'brief', text.trim() || 'Created the planner map.')
    return out
  }
  const result = parseSplits(text)!
  delete guide.editor
  guide.choices = result.choices
  guide.question = result.question
  guide.explanation = result.explanation
  p.live!.map = 'choosing'
  event(p, now, 'info', [nextBranch(guide)?.name, result.explanation, result.question].filter(Boolean).join(' — '))
  return p
}

export function leadShown(p: Project, show: Show, now: number, files: Finished = { turns: [] }): Project {
  if (!p.live?.lead) return p
  let out = clone(p)
  out.live!.lead!.checked = now
  out.live!.lead!.status = show.thread.status
  const done = finishedRuns(out, show)
  if (done.map && files.map) out = finishSetup(out, done.map, files.map, now, files.mapError)
  for (const { f, r } of done.turns) {
    const got = files.turns.find((x) => x.id === f.id)
    if (!got) continue
    const before: Area[] = got.before ? normalizeKinds(treeFromFiles(got.before, out.areas, now).areas) : out.areas
    out = loadPlan(out, got.after, now)
    out = applyReply(out, f.id, r.reply?.trim() ? r.reply : `Turn ${r.status} without a reply.`, before, now)
  }
  return out
}

// ─── The runner ─────────────────────────────────────────────────────────────

const POLL_MS = 1_500
type Job = { key: string; run: (b: Bridge) => Promise<(p: Project) => Project> }
const unsent = (p: Project) => p.feed.filter((f) => f.role === 'lead' && f.pending !== undefined && f.leadRun === undefined)
const due = (r: ThreadRef | undefined, now: number) => !!r && (r.checked ?? 0) + POLL_MS <= now

export function jobsFor(p: Project, connection: Connection, now: number): Job[] {
  const live = p.live
  if (!live) return []
  const jobs: Job[] = []
  const lead = live.lead
  const mapped = live.map === 'done' || (live.map === 'failed' && !live.setup)
  const waiting = p.feed.some((f) => f.pending !== undefined && f.leadRun !== undefined)
  const next = mapped && !waiting ? unsent(p)[0] : undefined
  const dir = live.planDir
  if (!dir) {
    jobs.push({
      key: `${p.id}:plan`,
      run: async (b) => {
        const old = p.areas.length > 1 ? filesFromAreas(p.areas, { vocab: p.vocab, stack: p.brief.stack, overview: p.brief.overview }) : undefined
        const seed = old?.files ?? [{ path: 'README.md', text: `# ${p.name}\n\n${p.areas[0]?.summary ?? ''}\n` }]
        const { dir } = await b.plan.init(p.id, seed)
        const files = await b.plan.read(p.id)
        return (x) => planReady(x, dir, files, old?.ids, Date.now())
      },
    })
    return jobs
  }
  if (!lead && live.map === 'start') {
    jobs.push({
      key: `${p.id}:lead`,
      run: async (b) => {
        const snap = await b.plan.snapshot(p.id, 'Before the map')
        const s = await b.start({ root: live.root, planDir: dir, title: `Lead · ${p.name}`, message: setupPrompt(p, dir), connection })
        return (x) => mapAsked(leadStarted(x, s, now), ordinalOf(s.runId) ?? 1, snap)
      },
    })
  }
  if (lead) {
    if (live.map === 'start') {
      jobs.push({
        key: `${p.id}:map`,
        run: async (b) => {
          const snap = await b.plan.snapshot(p.id, 'Before the map')
          const s = await b.send({ thread: lead.id, root: live.root, planDir: dir, runs: lead.runs, message: setupPrompt(p, dir), connection })
          return (x) => mapAsked(x, leadSent(x, s), snap)
        },
      })
    }
    if (next) {
      jobs.push({
        key: `${p.id}:turn:${next.id}`,
        run: async (b) => {
          const snap = await b.plan.snapshot(p.id, 'Before: ' + (next.message ?? '').slice(0, 120))
          const s = await b.send({
            thread: lead.id,
            root: live.root,
            planDir: dir,
            runs: lead.runs,
            message: turnPrompt(p, next, dir, true),
            connection,
          })
          return (x) => turnSent(x, next.id, leadSent(x, s), snap)
        },
      })
    }
    if ((live.map === 'reading' || waiting) && due(lead, now)) {
      jobs.push({
        key: `${p.id}:lead:show`,
        run: async (b) => {
          const show = await b.show({ thread: lead.id, messages: 12 })
          const done = finishedRuns(p, show)
          const files: Finished = { turns: [] }
          if (done.map) {
            const guide = live.setup?.guide
            files.map = await b.plan.read(p.id)
            if (guide) files.mapError = guidedError(guide, done.map, files.map)
            const restore = guide ? !guide.writing || !!files.mapError : false
            if (live.mapSnap && restore) {
              await b.plan.restore(p.id, live.mapSnap)
              files.map = await b.plan.read(p.id)
            }
            await b.plan.snapshot(p.id, 'Planner setup')
          }
          for (const { f, r } of done.turns) {
            const before = f.snap ? await b.plan.readAt(p.id, f.snap) : undefined
            if (f.snap && parseReply(r.reply ?? '').ask) await b.plan.restore(p.id, f.snap)
            const after = await b.plan.read(p.id)
            await b.plan.snapshot(p.id, 'Lead: ' + (f.message ?? '').slice(0, 120))
            files.turns.push({ id: f.id, before, after })
          }
          return (x: Project) => leadShown(x, show, Date.now(), files)
        },
      })
    }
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
  tick(ws: Workspace, now = Date.now()) {
    const connection = activeConnectionOf(ws)
    for (const p of ws.projects) {
      for (const job of jobsFor(p, connection, now)) {
        if (this.busy.has(job.key) || (this.failed.get(job.key) ?? 0) > now) continue
        this.busy.add(job.key)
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
          .finally(() => setTimeout(() => this.busy.delete(job.key), 300))
      }
    }
  }
}
