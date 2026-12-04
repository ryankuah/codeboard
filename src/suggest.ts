// Proposals drawn on the board: the saved plan with every open proposal's edits laid over it in place.
import type { Area, FeedItem, Relation } from './model.ts'
import type { NodeEdit, Review } from './review.ts'
import { isAsset, readNodes, readmeOf } from './planfs.ts'

export type Mark = 'add' | 'remove'

/** A suggested change to one node, accepted or rejected together with the edits it needs. */
export type Suggestion = {
  /** The request it belongs to. */
  item: string
  kind: 'add' | 'change' | 'remove'
  detail: string
  /** The files accepted or rejected together. */
  paths: string[]
  /** The other nodes those files belong to. */
  together: string[]
  /** Why it cannot be accepted yet. */
  locked?: string
  /** The planner is updating the proposal, so it cannot be decided on. */
  busy?: true
}

export type Overlay = {
  areas: Area[]
  assets: Record<string, string>
  nodes: Map<string, Suggestion>
  links: Map<string, Mark>
  sections: Map<string, Mark>
}

export const linkId = (from: string, relation: string, to: string) => from + '\n' + relation.toLowerCase() + '\n' + to
export const relationId = (from: string, relation: string) => from + '\n' + relation.toLowerCase()

export const pendingEdits = (review: Review) => review.edits.filter(e => !e.state)

/** Mark edits accepted or rejected. A proposal with nothing left to decide is finished. */
export function decide(review: Review, paths: Iterable<string>, state: NonNullable<NodeEdit['state']>) {
  const chosen = new Set(paths)
  for (const edit of review.edits) if (!edit.state && chosen.has(edit.path)) edit.state = state
  if (!pendingEdits(review).length) review.status = review.edits.some(e => e.state === 'accepted') ? 'applied' : 'discarded'
}

const targets = (r: Relation) => [...(r.type ? [r.type] : []), ...r.links.map(l => l.node)]

/** Relationships as proposed, with removed sections and links kept in place so they can be shown. */
function merge(id: string, old: Relation[] = [], next: Relation[], links: Overlay['links'], sections: Overlay['sections']): Relation[] {
  const was = new Map(old.map(r => [r.name.toLowerCase(), r]))
  const out = next.map(r => {
    const before = was.get(r.name.toLowerCase())
    if (!before) sections.set(relationId(id, r.name), 'add')
    const kept = new Set(r.links.map(l => l.node))
    const had = new Set(before?.links.map(l => l.node))
    for (const l of r.links) if (!had.has(l.node)) links.set(linkId(id, r.name, l.node), 'add')
    const merged = [...r.links]
    before?.links.forEach((l, i) => {
      if (kept.has(l.node)) return
      links.set(linkId(id, r.name, l.node), 'remove')
      merged.splice(Math.min(i, merged.length), 0, l)
    })
    return { ...r, links: merged }
  })
  const names = new Set(next.map(r => r.name.toLowerCase()))
  old.forEach((r, i) => {
    if (names.has(r.name.toLowerCase())) return
    sections.set(relationId(id, r.name), 'remove')
    for (const l of r.links) links.set(linkId(id, r.name, l.node), 'remove')
    out.splice(Math.min(i, out.length), 0, r)
  })
  return out
}

/**
 * The board with open proposals laid over the saved plan. A later proposal's edit to a file hides an earlier one's.
 * `busy` names requests being updated, whose suggestions wait.
 */
export function overlay(saved: Area[], savedAssets: Record<string, string> = {}, feed: FeedItem[], busy: (id: string) => boolean = () => false): Overlay {
  const owner = new Map<string, { item: FeedItem; review: Review; edit: NodeEdit }>()
  for (const item of feed) {
    const review = item.turn?.review
    if (review?.status !== 'ready') continue
    for (const edit of pendingEdits(review)) owner.set(edit.path, { item, review, edit })
  }
  const nodes = new Map<string, Suggestion>()
  const links: Overlay['links'] = new Map()
  const sections: Overlay['sections'] = new Map()
  const assets = { ...savedAssets }
  if (!owner.size) return { areas: saved, assets, nodes, links, sections }

  const readmes = [...owner.values()].filter(o => !isAsset(o.edit.path))
  const edited = new Set(readmes.map(o => o.edit.node))
  const kept = saved.filter(a => !edited.has(a.id))
  const stubs = kept.map(a => ({ path: readmeOf(a.id), text: '# ' + a.name }))
  const written = readmes.flatMap(o => o.edit.text === null ? [] : [{ path: o.edit.path, text: o.edit.text }])
  const proposed = new Map([...kept, ...readNodes([...stubs, ...written]).filter(a => edited.has(a.id))].map(a => [a.id, a]))
  const before = new Map(saved.map(a => [a.id, a]))

  const ids = [...new Set([...saved.map(a => a.id), ...proposed.keys()])]
  const areas = ids.map(id => {
    const was = before.get(id), now = proposed.get(id)
    if (!now) return was!
    if (!was || !edited.has(id)) return now
    return { ...now, relations: merge(id, was.relations, now.relations ?? [], links, sections) }
  })
  for (const { edit } of owner.values()) {
    const id = edit.text ?? edit.removedText
    if (isAsset(edit.path) && id !== undefined) assets[edit.path] = id
  }

  // Edits that only make sense together: a new node and the links to it, a removed node and the links that went with it.
  const root = new Map<string, string>()
  const find = (path: string): string => { const up = root.get(path) ?? path; return up === path ? path : find(up) }
  const join = (a: string, b: string) => root.set(find(a), find(b))
  const readmeEdit = (node: string, review: Review) => {
    const o = owner.get(readmeOf(node))
    return o?.review === review ? o.edit.path : undefined
  }
  for (const { review, edit } of owner.values()) {
    if (isAsset(edit.path)) {
      const own = readmeEdit(edit.node, review)
      if (own) join(edit.path, own)
      continue
    }
    const added = !before.has(edit.node), removed = !proposed.has(edit.node)
    if (!added && !removed) continue
    for (const a of added ? proposed.values() : before.values()) {
      if (!(a.relations ?? []).some(r => targets(r).includes(edit.node))) continue
      const other = readmeEdit(a.id, review)
      if (other) join(edit.path, other)
    }
  }
  const groups = new Map<string, string[]>()
  for (const path of owner.keys()) groups.set(find(path), [...(groups.get(find(path)) ?? []), path])
  const name = (node: string) => proposed.get(node)?.name ?? before.get(node)?.name ?? node

  for (const { item, review, edit } of owner.values()) {
    const node = edit.node
    const paths = groups.get(find(edit.path))!
    const kind = !before.has(node) ? 'add' : !proposed.has(node) ? 'remove' : 'change'
    const previous = nodes.get(node)
    const together = [...new Set(paths.map(p => owner.get(p)!.edit.node))].filter(n => n !== node).map(name)
    const waiting = busy(item.id)
    const locked = waiting ? 'The planner is updating this proposal.' : review.conflicts.length ? 'Settle the conflicts in the planner first.' : undefined
    nodes.set(node, {
      item: item.id,
      kind: previous && isAsset(edit.path) ? previous.kind : kind,
      detail: isAsset(edit.path) ? previous?.detail || edit.detail : edit.detail || previous?.detail || '',
      paths: [...new Set([...(previous?.paths ?? []), ...paths])],
      together: [...new Set([...(previous?.together ?? []), ...together])],
      ...(locked ? { locked } : {}),
      ...(waiting ? { busy: true as const } : {}),
    })
  }
  return { areas, assets, nodes, links, sections }
}

/** Nodes with a suggestion on or below them, so a closed section can say it holds one. */
export function suggestionsBelow(view: Overlay): Set<string> {
  const reach = new Set(view.nodes.keys())
  for (const key of [...view.links.keys(), ...view.sections.keys()]) reach.add(key.split('\n')[0])
  const into = new Map<string, string[]>()
  for (const a of view.areas) for (const r of a.relations ?? []) for (const t of targets(r)) into.set(t, [...(into.get(t) ?? []), a.id])
  const queue = [...reach]
  while (queue.length) for (const from of into.get(queue.shift()!) ?? []) if (!reach.has(from)) { reach.add(from); queue.push(from) }
  return reach
}

/**
 * The nodes a request changed or suggests changing, and those its conflicts are about, so they can be marked on the
 * board. Rejected edits are left out. A request that changed nothing marks the node it was about.
 */
export function changedBy(item: FeedItem): string[] {
  const review = item.turn?.review
  const ids = new Set<string>()
  for (const edit of review?.edits ?? []) if (edit.state !== 'rejected') ids.add(edit.node)
  for (const conflict of review?.conflicts ?? []) ids.add(conflict.node)
  const about = item.turn?.node ?? item.here
  if (!ids.size && about) ids.add(about)
  return [...ids]
}
