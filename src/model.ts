// Projects, their nodes and relationships, and planner conversations.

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

/** Version 0.1.0 (the last release) populated these three preset IDs without a user adding them. */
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

export type LiveLink = {
  planDir?: string
  linkedAt: number
}

/** A node linked from another, with an optional note on how the two connect. */
export type Link = { node: string; note?: string }

/**
 * A relationship written on its source node: a ## heading naming the category the linked nodes belong to
 * (itself a node, `type`, when one has that title), a line on what it means here, and the linked nodes in order.
 */
export type Relation = { name: string; type?: string; line?: string; links: Link[] }

/** A plan node identified by its folder path. */
export type Area = {
  id: string
  name: string
  summary: string
  updated: number
  /** Notes and open questions in file order. */
  items?: Item[]
  relations?: Relation[]
  page?: string
}

/** A note on a node. */
export type Item = { text: string; kind: 'note' | 'open'; options?: string[] }

export type FeedItem = {
  id: string
  role: 'you' | 'lead'
  text: string
  at: number
  message?: string
  pending?: number
  /** The run of `worker` that answers this message. */
  leadRun?: number
  /** The node the message was sent about (the card it was sent from). */
  here?: string
  worker?: string
  checked?: number
  candidates?: string[]
  continuation?: { kind: 'steer' | 'queue'; target: string }
  redirectedTo?: string
  inheritedFrom?: string
  revises?: string
  applies?: string
  /** The files of `applies` to accept. All of its open edits when absent. */
  accepts?: string[]
  snap?: string
  turn?: import('./lead.ts').Turn
  create?: { under?: string }
}

export type Project = {
  id: string
  name: string
  areas: Area[]
  /** Content ids of the images and visuals in the plan, by path. */
  assets?: Record<string, string>
  feed: FeedItem[]
  live?: LiveLink
  /** Nodes asked for from the app, written to the plan by the runner. */
  seeds?: { id: string; name: string }[]
}

export type Workspace = {
  version: 11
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
  at: Pick<FeedItem, 'here' | 'create' | 'revises' | 'applies' | 'accepts'> = {},
  now = Date.now(),
  id = uid(),
): { p: Project; id: string } {
  const clean = text.trim()
  if (!clean) return { p: project, id: '' }
  const feed = [...project.feed, { id: uid(), role: 'you' as const, text: clean, at: now }]
  const item: FeedItem = { id, role: 'lead', at: now, text: 'Working…', message: clean, pending: now, here: at.here }
  if (!at.revises && !at.applies) {
    const working = project.feed.filter(f => f.pending !== undefined && !f.applies && !f.redirectedTo && f.role === 'lead')
    if (working.length) {
      item.candidates = working.map(f => f.id)
      item.text = 'Checking related work…'
    }
  }
  if (at.revises) item.revises = at.revises
  if (at.applies) item.applies = at.applies
  if (at.accepts) item.accepts = [...at.accepts]
  if (at.create) item.create = { ...at.create }
  feed.push(item)
  return { p: { ...project, feed }, id }
}

export const conflictsOf = (p: Project) => p.feed.filter((f) => f.turn?.review?.status === 'ready' && f.turn.review.conflicts.some(c => !c.answer))
export const readingOf = (p: Project) => p.feed.filter((f) => f.role === 'lead' && f.pending !== undefined)
