import type { Area, SystemVariation } from './model.ts'
import { branchesOf, treeOfNode } from './trees.ts'

export type SystemUse = {
  definition: Area
  owner: Area
  excluded: boolean
  changes: { source: Area; rule: SystemVariation }[]
}

export function participantsOf(section: Area) {
  return section.groups?.find(g => g.name.toLowerCase() === 'applies to')?.nodes ?? []
}

/** Derive inheritance from the current tree, without writing defaults into child files. */
export function systemsOf(areas: Area[]) {
  const owned = new Map<string, Area[]>()
  const uses = new Map<string, SystemUse[]>()
  const byId = new Map(areas.map(a => [a.id, a]))
  const explicit = new Map<string, SystemUse[]>()
  const trees = [...new Set(areas.map(a => treeOfNode(a.id)))].map(tree => ({ tree, children: branchesOf(areas, tree) }))
  for (const { children } of trees) {
    for (const [parent, direct] of children) {
      const owner = byId.get(parent)
      if (!owner) continue
      const definitions = direct.filter(d => d.shared || d.section)
      if (definitions.length) owned.set(parent, definitions)
      for (const definition of definitions.filter(d => d.section)) {
        for (const id of participantsOf(definition)) {
          if (!byId.has(id) || id === owner.id || id === definition.id) continue
          const list = explicit.get(id) ?? []
          list.push({ owner, definition, excluded: false, changes: [] })
          explicit.set(id, list)
        }
      }
    }
  }
  for (const { tree, children } of trees) {
    function visit(node: Area, inherited: SystemUse[]) {
      const effective = [...inherited, ...(explicit.get(node.id) ?? [])].map(use => {
        const rule = node.variations?.find(v => v.system === use.definition.id)
        if (!rule) return use
        const prior = rule.mode === 'adds' ? use.changes : []
        return { ...use, excluded: rule.mode === 'excludes' || (rule.mode === 'adds' && use.excluded),
          changes: [...prior, { source: node, rule }] }
      })
      uses.set(node.id, effective)
      const direct = children.get(node.id) ?? []
      const definitions = (owned.get(node.id) ?? []).filter(d => d.shared)
      const defaults = definitions.map(definition => ({ definition, owner: node, excluded: false, changes: [] }))
      const next = [...effective.filter(use => use.definition.shared), ...defaults]
      for (const child of direct) visit(child, (child.shared || child.section) ? [] : next)
    }
    const root = byId.get(tree)
    if (root) visit(root, [])
    else for (const child of children.get(tree) ?? []) visit(child, [])
  }
  return { owned, uses }
}

/** Keep the path to an applicable descendant even when an intermediate node opted out. */
export function projectSystems(owner: string, selected: string[], branches: Map<string, Area[]>, uses: Map<string, SystemUse[]>) {
  const visible = new Set<string>()
  function visit(parent: string) {
    for (const child of branches.get(parent) ?? []) {
      if (child.shared || child.section) continue
      visit(child.id)
      if (visible.has(child.id) || uses.get(child.id)?.some(use => !use.excluded && selected.includes(use.definition.id))) {
        visible.add(child.id)
        visible.add(parent)
      }
    }
  }
  visit(owner)
  return { selected, visible }
}
