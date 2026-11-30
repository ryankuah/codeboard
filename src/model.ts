// Projects, their user-defined trees, and planner conversations.

export type ProviderKind = 'codex' | 'claude' | 'antigravity'

export type Connection = {
  id: string
  provider: ProviderKind
  name: string
  model: string
  command?: string
  catalog?: { id: string; name: string; isDefault?: boolean }[]
}

export const PROVIDER_DEFAULTS: Record<ProviderKind, { label: string; defaultModel: string; models: string[] }> = {
  codex: { label: 'Codex', defaultModel: '', models: [] },
  claude: { label: 'Claude Code', defaultModel: 'sonnet', models: ['sonnet', 'opus', 'haiku'] },
  antigravity: { label: 'Google Antigravity', defaultModel: '', models: [] },
}

/** Version 0.1.0 populated these three preset IDs without a user adding them. */
export function savedConnections(connections?: Connection[]): Connection[] {
  return Array.isArray(connections) ? connections.filter(c => c.id !== c.provider + '-default') : []
}

export function activeConnectionOf(ws: Pick<Workspace, 'connections' | 'activeConnection'>): Connection | undefined {
  return ws.connections.find(c => c.id === ws.activeConnection)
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

export type LiveLink = {
  lead?: ThreadRef
  planDir?: string
  linkedAt: number
}

export type NodeKind = 'root' | 'node'

/** A plan node identified by its folder path. */
export type Area = {
  id: string
  kind: NodeKind
  name: string
  summary: string
  updated: number
  /** A definition owned by this node's parent and inherited by its ordinary children. */
  shared?: boolean
  /** A flat section with optional explicit participants. */
  section?: boolean
  variations?: SystemVariation[]
  /** Notes and open questions in file order. */
  items?: Item[]
  /** The connections under ## Connections, grouped by what they are to this node. */
  groups?: LinkGroup[]
  page?: string
}

/** Links from previously saved boards are retained when reading a node. */
export type LinkGroup = { name: string; nodes: string[] }
export type SystemVariation = { system: string; mode: 'adds' | 'overrides' | 'excludes'; text: string }

/** A note. It belongs to the node whose file it is in, and to every node in `tags`. */
export type Item = { text: string; kind: 'note' | 'open'; options?: string[]; tags?: string[]; refs?: string[] }

export type FeedItem = {
  id: string
  role: 'you' | 'lead' | 'event'
  text: string
  at: number
  message?: string
  pending?: number
  leadRun?: number
  /** The node the message was sent about (the card it was sent from). */
  here?: string
  tree?: string
  answering?: string
  worker?: string
  checked?: number
  candidates?: string[]
  continuation?: { kind: 'steer' | 'queue'; target: string }
  redirectedTo?: string
  draftRun?: boolean
  inheritedFrom?: string
  revises?: string
  applies?: string
  snap?: string
  turn?: import('./lead.ts').Turn
  area?: string
  create?: { under?: string }
  relationship?: { to: string; reason: string }
}

export type PlanTree = { id: string; name: string }

export type Project = {
  id: string
  name: string
  areas: Area[]
  feed: FeedItem[]
  live?: LiveLink
  trees?: PlanTree[]
  activeTree?: string
  /** Left to right on the canvas. Starts with the largest tree; new trees join at the end. */
  canvasOrder?: string[]
  collapsed?: string[]
  /** Sections filtering the canvas. */
  filters?: string[]
}

export type Workspace = {
  version: 10
  active: string
  projects: Project[]
  connections: Connection[]
  activeConnection: string
}

const uid = () => crypto.randomUUID()
// ─── User actions ───────────────────────────────────────────────────────────

export function newProject(name: string): Project {
  return { id: uid(), name, areas: [], feed: [] }
}

export function ask(
  project: Project,
  text: string,
  at: Pick<FeedItem, 'here' | 'answering' | 'create' | 'tree' | 'relationship' | 'revises' | 'applies'> = {},
  now = Date.now(),
  id = uid(),
): { p: Project; id: string } {
  const clean = text.trim()
  if (!clean) return { p: project, id: '' }
  const feed = [...project.feed, { id: uid(), role: 'you' as const, text: clean, at: now }]
  const item: FeedItem = { id, role: 'lead', at: now, text: 'Working…', message: clean, pending: now, here: at.here, tree: at.tree, answering: at.answering }
  if (!at.revises && !at.applies && !at.answering && !at.relationship) {
    const working = project.feed.filter(f => f.pending !== undefined && !f.applies && !f.relationship && !f.redirectedTo && f.role === 'lead')
    if (working.length) {
      item.candidates = working.map(f => f.id)
      item.text = 'Checking related work…'
    }
  }
  if (at.revises) item.revises = at.revises
  if (at.applies) item.applies = at.applies
  if (at.relationship) item.relationship = at.relationship
  if (at.create) item.create = { ...at.create }
  for (let i = 0; i < feed.length; i++) {
    const f = feed[i]
    if (at.answering && f.id === at.answering && f.turn?.conflict) feed[i] = { ...f, turn: { ...f.turn, conflict: { ...f.turn.conflict, answered: clean } } }
  }
  feed.push(item)
  return { p: { ...project, feed }, id }
}

export const conflictsOf = (p: Project) => p.feed.filter((f) => (f.turn?.conflict && !f.turn.conflict.answered) || (f.turn?.review?.status === 'ready' && f.turn.review.conflicts.some(c => !c.answer)))
export const readingOf = (p: Project) => p.feed.filter((f) => f.role === 'lead' && f.pending !== undefined)
