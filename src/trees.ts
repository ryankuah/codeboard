import type { Area, FeedItem, PlanTree, Project } from './model.ts'
import { ROOT, slug } from './planfs.ts'

// Plans created before named trees use the original project folder as their root.
export function treeOfNode(id: string): string {
  return /^trees\/[^/]+/.exec(id)?.[0] ?? ROOT
}

export function treesOf(p: Project): PlanTree[] {
  const trees = new Map((p.trees ?? []).map((tree) => [tree.id, tree]))
  for (const area of p.areas) {
    const id = treeOfNode(area.id)
    if (!trees.has(id)) trees.set(id, { id, name: p.areas.find((a) => a.id === id)?.name ?? (id === ROOT ? p.name : id.split('/').pop()!) })
  }
  if (!trees.size && p.feed.some((f) => f.message)) trees.set(ROOT, { id: ROOT, name: p.name })
  const order = p.canvasOrder
  const size = (id: string) => p.areas.filter(a => treeOfNode(a.id) === id).length
  const at = (id: string) => !order ? -size(id) : order.includes(id) ? order.indexOf(id) : order.length
  return [...trees.values()].sort((a, b) => at(a.id) - at(b.id))
}

export function addTree(p: Project, name: string): Project {
  const base = 'trees/' + slug(name)
  const used = new Set(treesOf(p).map((t) => t.id))
  let id = base
  for (let n = 2; used.has(id); n++) id = base + '-' + n
  return { ...p, trees: [...(p.trees ?? []), { id, name }], activeTree: id }
}

/** Every tree a message concerns: what it was sent about, what it would edit, and the rules it conflicts with. */
export function treesOfTurn(f: FeedItem): Set<string> {
  const review = f.turn?.review
  const nodes = review ? [...review.edits, ...review.conflicts].map(x => x.node) : []
  return new Set(nodes.length ? nodes.map(treeOfNode) : [treeOfTurn(f)])
}

export function treeOfTurn(f: FeedItem) {
  return f.tree ?? treeOfNode(f.here ?? f.turn?.node ?? ROOT)
}

/** Actual ancestors on the canvas, nearest first. */
export function ancestorsOf(areas: Area[], id: string): string[] {
  const root = treeOfNode(id)
  const byId = new Map(areas.map((a) => [a.id, a]))
  const parents: string[] = []
  let current = id
  while (current !== root) {
    const slash = current.lastIndexOf('/')
    current = slash < 0 ? root : current.slice(0, slash)
    if (current === root || byId.has(current)) parents.push(current)
  }
  return parents
}

/** The node one step up, or undefined at a tree root. */
export function parentOf(areas: Area[], id: string): string | undefined {
  return ancestorsOf(areas, id)[0]
}

// Older plan folders can contain intermediate directories without a node file.
export function branchesOf(areas: Area[], root: string) {
  const nodes = areas.filter((a) => treeOfNode(a.id) === root && a.id !== root)
  const ids = new Set(nodes.map((a) => a.id))
  const branches = new Map<string, Area[]>()
  for (const node of nodes) {
    let parent = node.id
    do {
      const slash = parent.lastIndexOf('/')
      parent = slash < 0 ? root : parent.slice(0, slash)
    } while (parent !== root && !ids.has(parent))
    const children = branches.get(parent) ?? []
    children.push(node)
    branches.set(parent, children)
  }
  return branches
}
