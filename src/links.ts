import type { Area } from './model.ts'
import { authoredRelationships } from './relationships.ts'
import type { SystemUse } from './systems.ts'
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

/** The card a node is drawn on. Sections and their older detail files are drawn on their owner. */
export function cardOf(areas: Area[], id: string): string {
  const line = [id, ...ancestorsOf(areas, id)]
  const section = line.filter(x => areas.some(a => a.id === x && (a.shared || a.section))).at(-1)
  return (section && parentOf(areas, section)) ?? id
}

/**
 * The canvas filtered by the selected sections: their owners, every node they apply to, and nodes linked to them by name.
 * Ancestors stay so each node keeps its place. `linked` says why a node that does not list the rule is shown.
 */
export function ruleView(areas: Area[], uses: Map<string, SystemUse[]>, rules: string[]) {
  const members = new Set(rules.map(id => cardOf(areas, id)))
  const names = new Map(areas.map(a => [a.id, a.name]))
  const linked = new Map<string, string[]>()
  const explain = (card: string, text: string) => {
    if (!linked.get(card)?.includes(text)) linked.set(card, [...linked.get(card) ?? [], text])
  }
  for (const [id, list] of uses) for (const use of list) {
    if (use.excluded || !rules.includes(use.definition.id)) continue
    const card = cardOf(areas, id)
    members.add(card)
    // The rule reaches a section on this card, which does not list it.
    if (card !== id) explain(card, [use.definition.name, 'applies to', names.get(id)].join(' '))
  }
  for (const link of linksIn(areas)) {
    if (link.kind !== 'named') continue
    const [from, to] = [link.source, link.target].map(id => rules.some(r => within(id, r)))
    if (from === to) continue
    const other = from ? link.target : link.source
    const card = cardOf(areas, other)
    if (members.has(card)) continue
    const text = [link.source !== card && names.get(link.source), link.reason, link.target !== card && names.get(link.target)].filter(Boolean).join(' ')
    explain(card, text)
  }
  const nodes = new Set([...members, ...linked.keys()])
  const visible = new Set([...nodes].flatMap(id => [id, ...ancestorsOf(areas, id), treeOfNode(id)]))
  return { nodes, visible, linked }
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
