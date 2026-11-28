import type { GuidedSetup } from './guided.ts'
// The planner model: a tree of nodes (read from a folder of README.md files) and agent runs.

export type ProviderKind = 'codex' | 'claude' | 'antigravity'

export type Connection = {
  id: string
  provider: ProviderKind
  name: string
  model: string
  command?: string
}

export const PROVIDER_DEFAULTS: Record<ProviderKind, { label: string; defaultModel: string; models: string[] }> = {
  codex: { label: 'Codex', defaultModel: '', models: [] },
  claude: { label: 'Claude Code', defaultModel: 'sonnet', models: ['sonnet', 'opus', 'haiku'] },
  antigravity: { label: 'Google Antigravity', defaultModel: '', models: [] },
}

export function defaultConnections(): Connection[] {
  return [
    { id: 'codex-default', provider: 'codex', name: 'Codex', model: PROVIDER_DEFAULTS.codex.defaultModel },
    { id: 'claude-default', provider: 'claude', name: 'Claude Code', model: PROVIDER_DEFAULTS.claude.defaultModel },
    { id: 'antigravity-default', provider: 'antigravity', name: 'Google Antigravity', model: PROVIDER_DEFAULTS.antigravity.defaultModel },
  ]
}

export function activeConnectionOf(ws: Workspace): Connection {
  return ws.connections.find((c) => c.id === ws.activeConnection) ?? ws.connections[0] ?? defaultConnections()[0]
}

/** Upgrades empty or stale models on saved connections once live provider catalogs are discovered. */
export function reconcileConnections(
  connections: Connection[],
  providers: Array<{ id: ProviderKind; defaultModel: string; models: string[]; live?: boolean }>,
): Connection[] {
  let changed = false
  const next = connections.map((c) => {
    if (c.command?.trim()) return c
    const prov = providers.find((p) => p.id === c.provider)
    if (!prov || !prov.defaultModel) return c
    const cur = c.model.trim()
    const valid = cur !== '' && prov.models.includes(cur)
    if (!cur || (prov.live && prov.models.length > 0 && !valid)) {
      if (cur !== prov.defaultModel) {
        changed = true
        return { ...c, model: prov.defaultModel }
      }
    }
    return c
  })
  return changed ? next : connections
}

/** An agent session thread. `runs` is the run we last asked for; `seen` the last one we read. */
export type ThreadRef = {
  id: string
  runs: number
  seen: number
  status?: string
  checked?: number
}

/** A planner backed by a local plan folder and an optional repo folder. */
export type LiveLink = {
  root: string
  title: string
  lead?: ThreadRef
  map?: 'start' | 'reading' | 'choosing' | 'done' | 'failed'
  setup?: {
    kind: 'repo' | 'idea'
    guide: GuidedSetup
  }
  mapRun?: number
  planDir?: string
  mapSnap?: string
  linkedAt: number
}

export type NodeKind = 'root' | 'section' | 'flow' | 'step' | 'foundation'

export type Vocab = {
  root: string
  section?: string
  sections?: string
  group: string
  groups: string
  part: string
  parts: string
  shared: string
  sharedTitle: string
  ordered: boolean
  link: string
  icon: 'house' | 'server' | 'package' | 'boxes' | 'gamepad'
}

export type Area = {
  id: string
  kind: NodeKind
  parent?: string
  route?: string
  ordered?: boolean
  uses?: string[]
  soft?: string[]
  name: string
  summary: string
  keywords: string[]
  files: string[]
  updated: number
  fallback?: boolean
  notes?: Note[]
  page?: string
  open?: Gap[]
  /** Every bullet on the node in file order: notes and open questions. What its card shows. */
  items?: Item[]
}

export type Item = { text: string; kind: 'note' | 'open'; options?: string[] }
export type Note = { text: string; at?: number }
export type Gap = { q: string; options?: string[] }
export type Brief = { overview: string; stack: string[]; updated: number }

export type FeedItem = {
  id: string
  role: 'you' | 'lead' | 'event'
  text: string
  at: number
  message?: string
  pending?: number
  tone?: 'ask' | 'info' | 'warn' | 'brief'
  leadRun?: number
  here?: string
  answering?: string
  snap?: string
  turn?: import('./lead.ts').Turn
  area?: string
  direct?: boolean
  create?: { under?: string }
  review?: 'ready' | 'accepted'
}

export type Project = {
  id: string
  name: string
  color: number
  brief: Brief
  vocab: Vocab
  areas: Area[]
  feed: FeedItem[]
  live?: LiveLink
}

export type Workspace = {
  version: 10
  active: string
  projects: Project[]
  connections: Connection[]
  activeConnection: string
}

const uid = () => crypto.randomUUID()
export const areaName = (p: Project, id?: string) => p.areas.find((a) => a.id === id)?.name ?? 'Shared'

// ─── Tree ───────────────────────────────────────────────────────────────────

export const rootOf = (p: Project) => p.areas.find((a) => a.kind === 'root')
export const childrenOf = (p: Project, parentId: string) => p.areas.filter((a) => a.parent === parentId)

export function pathTo(p: Project, id?: string): Area[] {
  const out: Area[] = []
  let n = p.areas.find((a) => a.id === id)
  while (n) {
    out.unshift(n)
    const parent: string | undefined = n.parent
    n = p.areas.find((a) => a.id === parent)
  }
  return out
}

export function subtree(p: Project, id: string): Set<string> {
  const out = new Set([id])
  for (let grew = true; grew; ) {
    grew = false
    for (const a of p.areas) {
      if (a.parent && out.has(a.parent) && !out.has(a.id)) {
        out.add(a.id)
        grew = true
      }
    }
  }
  return out
}

export const usedBy = (p: Project, id: string) => p.areas.filter((a) => a.uses?.includes(id))

export function event(p: Project, now: number, tone: FeedItem['tone'], text: string) {
  p.feed.push({ id: uid(), role: 'event', at: now, tone, text })
}

// ─── User actions ───────────────────────────────────────────────────────────

export function newProject(name: string, color: number, vocab: Vocab, now = Date.now()): Project {
  const root: Area = { id: '.', kind: 'root', name, summary: '', keywords: [], files: [], updated: now, fallback: true }
  return { id: uid(), name, color, brief: { overview: '', stack: [], updated: now }, vocab, areas: [root], feed: [] }
}

export function ask(
  project: Project,
  text: string,
  at: { here?: string; answering?: string; direct?: boolean; create?: { under?: string } } = {},
  now = Date.now(),
  id = uid(),
): { p: Project; id: string } {
  const clean = text.trim()
  if (!clean) return { p: project, id: '' }
  const feed = [...project.feed, { id: uid(), role: 'you' as const, text: clean, at: now }]
  const item: FeedItem = { id, role: 'lead', at: now, text: 'Working…', message: clean, pending: now, here: at.here, answering: at.answering }
  if (at.direct) item.direct = true
  if (at.create) item.create = { ...at.create }
  for (let i = 0; i < feed.length; i++) {
    const f = feed[i]
    if (at.answering && f.id === at.answering && f.turn?.conflict) feed[i] = { ...f, turn: { ...f.turn, conflict: { ...f.turn.conflict, answered: clean } } }
    else if (at.here && !at.create && f.review === 'ready' && f.turn?.node === at.here) feed[i] = { ...f, review: 'accepted' }
  }
  feed.push(item)
  return { p: { ...project, feed }, id }
}

export function accept(project: Project, ids: string[]): Project {
  const set = new Set(ids)
  return { ...project, feed: project.feed.map((f) => (set.has(f.id) && f.review === 'ready' ? { ...f, review: 'accepted' as const } : f)) }
}

export const conflictsOf = (p: Project) => p.feed.filter((f) => f.turn?.conflict && !f.turn.conflict.answered)
export const readingOf = (p: Project) => p.feed.filter((f) => f.role === 'lead' && f.pending !== undefined)
export const readyOf = (p: Project) => p.feed.filter((f) => f.role === 'lead' && f.review === 'ready' && f.pending === undefined)
export const nodeOf = (p: Project, f: FeedItem) => f.turn?.node ?? f.create?.under ?? f.here ?? rootOf(p)?.id ?? '.'
