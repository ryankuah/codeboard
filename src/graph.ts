// The plan as a graph: every link is (from, relationship, to), and a relationship names a category that can itself be a node.
import type { Area, Link } from './model.ts'

/** A clickable section on a card: one of the node's relationships, or, on a category node, another node's use of it. */
export type Section = {
  key: string
  name: string
  /** The ## heading this section is written under, on the node that wrote it. */
  relation: string
  line?: string
  links: Link[]
  /** The category node this relationship is named after. */
  type?: string
  /** For a flipped section: the node that wrote the relationship. */
  source?: string
}

/** Nodes nothing links to and nothing uses as a relationship. Their trees start the canvas. */
export function rootsOf(areas: Area[]): Area[] {
  const reached = new Set<string>()
  for (const a of areas) for (const r of a.relations ?? []) {
    if (r.type) reached.add(r.type)
    for (const l of r.links) reached.add(l.node)
  }
  const roots = areas.filter(a => !reached.has(a.id))
  return roots.length || !areas.length ? roots : [areas[0]]
}

/** Every node in the order it is first met walking the canvas from its roots, so flipped sections follow written order. */
export function orderOf(areas: Area[]): Map<string, number> {
  const byId = new Map(areas.map(a => [a.id, a]))
  const order = new Map<string, number>()
  const queue = rootsOf(areas).map(a => a.id)
  while (queue.length) {
    const id = queue.shift()!
    if (order.has(id)) continue
    order.set(id, order.size)
    for (const r of byId.get(id)?.relations ?? []) queue.push(...r.links.map(l => l.node))
  }
  for (const a of areas) if (!order.has(a.id)) order.set(a.id, order.size)
  return order
}

/** The sections on a node's card: its own relationships, then every relationship elsewhere named after it. */
export function sectionsOf(areas: Area[], id: string, order = orderOf(areas)) {
  const node = areas.find(a => a.id === id)
  const own: Section[] = (node?.relations ?? []).map(r => ({ key: 'r:' + r.name, name: r.name, relation: r.name, line: r.line, links: r.links, type: r.type }))
  const flipped: Section[] = areas
    .filter(a => a.id !== id)
    .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
    .flatMap(a => (a.relations ?? []).filter(r => r.type === id && r.links.length)
      .map(r => ({ key: 'f:' + a.id + ':' + r.name, name: a.name, relation: r.name, line: r.line, links: r.links, source: a.id })))
  return { own, flipped }
}

/** What a decision on these nodes rests on: the nodes they link to, the nodes linking to them, and their categories. */
export function dependenciesOf(areas: Area[], nodes: Iterable<string>): Set<string> {
  const out = new Set<string>()
  const wanted = new Set(nodes)
  for (const id of wanted) out.add(id)
  for (const a of areas) for (const r of a.relations ?? []) {
    const ends = [a.id, ...(r.type ? [r.type] : []), ...r.links.map(l => l.node)]
    const touches = wanted.has(a.id) || (r.type && wanted.has(r.type)) || r.links.some(l => wanted.has(l.node))
    if (!touches) continue
    if (wanted.has(a.id) || (r.type && wanted.has(r.type))) for (const end of ends) out.add(end)
    else { out.add(a.id); if (r.type) out.add(r.type) }
  }
  return out
}

/** Every link in words, for the planner. */
export function factsOf(areas: Area[]): string[] {
  return areas.flatMap(a => (a.relations ?? []).flatMap(r => [
    ...(r.line ? [`[${a.id}] ## ${r.name}: ${r.line}`] : []),
    ...r.links.map(l => `[${a.id}] —${r.name}${r.type ? ` (category node [${r.type}])` : ' (no category node yet)'}→ [${l.node}]${l.note ? ' — ' + l.note : ''}`),
  ]))
}

// ─── Places on the canvas ───────────────────────────────────────────────────
// A node can be drawn more than once, so each drawn card is named by the path of sections opened to reach it.

export const childPath = (parent: string, section: string, id: string) => parent + '›' + section + '›' + id
export const sectionKey = (path: string, section: string) => path + '#' + section
export const categoryKey = (path: string, section: string) => path + '#' + section + '#category'

/** The sections to open so a node shows up, following the shortest path from a root. */
export function revealKeys(areas: Area[], id: string): string[] {
  const byId = new Map(areas.map(a => [a.id, a]))
  const queue: { id: string; path: string; keys: string[] }[] = rootsOf(areas).map(a => ({ id: a.id, path: a.id, keys: [] }))
  const seen = new Set<string>()
  while (queue.length) {
    const at = queue.shift()!
    if (at.id === id) return at.keys
    if (seen.has(at.id)) continue
    seen.add(at.id)
    for (const r of byId.get(at.id)?.relations ?? []) {
      const key = 'r:' + r.name
      const open = [...at.keys, sectionKey(at.path, key)]
      if (r.type === id) return [...open, categoryKey(at.path, key)]
      for (const l of r.links) queue.push({ id: l.node, path: childPath(at.path, key, l.node), keys: open })
    }
  }
  return []
}
