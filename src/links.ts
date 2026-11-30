import type { Area } from './model.ts'
import { authoredRelationships } from './relationships.ts'
import { ancestorsOf, parentOf, treeOfNode } from './trees.ts'

export type Link = { source: string; target: string; reason: string; kind: 'named' | 'applies' | 'varies' }

const verbs = { adds: 'adds to', overrides: 'overrides', excludes: 'is excluded from' }

/** Every connection written in the plan, wherever its two ends are. */
export function linksIn(areas: Area[]): Link[] {
  const ids = new Set(areas.map(a => a.id))
  return areas.flatMap(a => {
    const varied = (a.variations ?? []).filter(v => ids.has(v.system))
    const systems = new Set(varied.map(v => v.system))
    return [
      ...authoredRelationships(a, areas)
        .filter(edge => !(edge.reason === 'references' && systems.has(edge.target)))
        .map(edge => ({ source: a.id, ...edge, kind: a.section && edge.reason.toLowerCase() === 'applies to' ? 'applies' as const : 'named' as const })),
      ...varied.map(v => ({ source: a.id, target: v.system, reason: verbs[v.mode], kind: 'varies' as const })),
    ]
  })
}

const within = (id: string, branch: string) => id === branch || id.startsWith(branch + '/')

/** A card is a node plus the sections written on it. A selected section stands alone. */
export function membersOf(areas: Area[], id: string): Set<string> {
  const selected = areas.find(a => a.id === id)
  const sections = selected?.shared || selected?.section ? [id]
    : areas.filter(a => (a.shared || a.section) && parentOf(areas, a.id) === id).map(a => a.id)
  return new Set([id, ...areas.filter(a => sections.some(s => within(a.id, s))).map(a => a.id)])
}

/** Connections that leave the selected card. Lines the tree already draws for a rule's own branch are left out. */
export function linksOf(areas: Area[], id: string): Link[] {
  const members = membersOf(areas, id)
  return linksIn(areas).filter(link => {
    if (members.has(link.source) === members.has(link.target)) return false
    if (link.kind === 'named') return true
    const [section, user] = link.kind === 'applies' ? [link.source, link.target] : [link.target, link.source]
    const owner = parentOf(areas, section)
    return !owner || (owner !== user && !ancestorsOf(areas, user).includes(owner))
  })
}

/** The nearest node that is drawn, for ends inside a folded branch. */
export function shownAt(areas: Area[], shown: ReadonlySet<string>, id: string): string | undefined {
  return [id, ...ancestorsOf(areas, id), treeOfNode(id)].find(x => shown.has(x))
}

/** What a decision on these nodes rests on: their ancestors, the rules that reach them, and direct connections. */
export function dependenciesOf(areas: Area[], nodes: Iterable<string>): Set<string> {
  const out = new Set<string>()
  const links = linksIn(areas)
  for (const id of nodes) {
    const line = [id, ...ancestorsOf(areas, id)]
    for (const x of line) out.add(x)
    for (const a of areas) if ((a.shared || a.section) && line.includes(parentOf(areas, a.id) ?? '')) out.add(a.id)
    for (const link of links) {
      if (link.source === id) out.add(link.target)
      if (link.target === id) out.add(link.source)
    }
  }
  return out
}
