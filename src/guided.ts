// The draft stays with the project while the user decides one generation at a time.
import type { Project } from './model.ts'
import { ROOT, SHARED, readmeOf, slug, treeFromFiles } from './planfs.ts'
import type { PlanFile } from './planfs.ts'

export type Split = { label: string; children: string[]; descriptions?: (string | null)[] }
export type Branch = { id: string; name: string; parent?: string; description?: string; choices?: Split[] }
export type GuidedSetup = {
  about: string
  nodes: Branch[]
  reviewed: string[]
  choices?: Split[]
  editor?: { selected?: number; children?: string; feedback?: string }
  feedback?: string
  question?: string
  explanation?: string
  error?: string
  writing?: boolean
}

export function nextBranch(g: GuidedSetup) {
  return g.nodes.find((node) => !g.reviewed.includes(node.id))
}

export function parseSplits(text: string) {
  const lines = text.trim().split(/\r?\n/).map((s) => s.trim())
  const first = lines.findIndex((line) => /^@(split|ask|leaf)\b/i.test(line))
  if (first < 0) return
  const explanation = lines.slice(0, first).join('\n').trim()
  const choices: Split[] = []
  for (const line of lines.slice(first).filter(Boolean)) {
    if (/^@leaf$/i.test(line) && !choices.length) return { explanation, choices }
    if (/^@ask\s+/i.test(line) && !choices.length) return { explanation, choices, question: line.slice(5).trim() }
    const tag = /^@(split|child|description)\s+(.+)$/i.exec(line)
    if (!tag) return
    const option = choices.at(-1)
    if (tag[1].toLowerCase() === 'split') choices.push({ label: tag[2], children: [] })
    else if (option && tag[1].toLowerCase() === 'child') option.children.push(tag[2])
    else if (option?.children.length) {
      option.descriptions ??= []
      option.descriptions[option.children.length - 1] = tag[2]
    }
    else return
  }
  if (!choices.length || choices.some((s) => !s.children.length || !validNames(s.children))) return
  return { explanation, choices }
}

export function validNames(names: string[]) {
  return names.every((s) => !!s.trim() && !/[\r\n\t]/.test(s)) && new Set(names.map((s) => s.trim().toLowerCase())).size === names.length
}

export function childDescription(split: Split | undefined, name: string) {
  return split?.descriptions?.[split.children.indexOf(name)] ?? undefined
}

function nextTurn(p: Project) {
  const live = p.live!
  live.map = 'start'
  delete live.mapRun
}

export function decideSplit(project: Project, parentId: string, names: string[]): Project {
  const p = structuredClone(project)
  const g = p.live?.setup?.guide
  const current = g && nextBranch(g)
  if (!g || p.live?.map !== 'choosing' || current?.id !== parentId || !validNames(names)) return project
  current.choices = g.choices
  const selected = g.choices?.[g.editor?.selected ?? 0]
  delete g.editor
  const taken = new Set(g.nodes.map((n) => n.id))
  for (const name of names.map((s) => s.trim())) {
    const base = slug(name)
    const segment = parentId === ROOT && base === SHARED ? 'shared-area' : base
    const path = parentId === ROOT ? segment : parentId + '/' + segment
    let id = path
    for (let n = 2; taken.has(id); n++) id = path + '-' + n
    taken.add(id)
    g.nodes.push({ id, name, parent: parentId, description: childDescription(selected, name) })
  }
  g.reviewed.push(parentId)
  delete g.choices
  delete g.feedback
  delete g.question
  delete g.explanation
  if (nextBranch(g)) nextTurn(p)
  return p
}

export function reviseSplit(project: Project): Project {
  const p = structuredClone(project)
  const g = p.live?.setup?.guide
  if (!g || p.live?.map !== 'choosing' || !g.reviewed.length || g.writing) return project
  delete g.editor
  const last = g.reviewed.pop()!
  const children = g.nodes.filter((node) => node.parent === last)
  // Breadth-first review means these children have not themselves been reviewed.
  g.nodes = g.nodes.filter((node) => node.parent !== last)
  const previous = { label: 'Previous choice', children: children.map((n) => n.name), descriptions: children.map((n) => n.description ?? null) }
  g.choices = [previous, ...(g.nodes.find((n) => n.id === last)?.choices ?? []).filter((s) => s.children.join('\n') !== previous.children.join('\n'))]
  delete g.question
  delete g.feedback
  delete g.explanation
  return p
}

export function discussSplit(project: Project, feedback: string): Project {
  const p = structuredClone(project)
  const g = p.live?.setup?.guide
  if (!g || !nextBranch(g) || p.live?.map !== 'choosing' || !feedback.trim()) return project
  delete g.editor
  g.feedback = feedback.trim()
  p.feed.push({ id: crypto.randomUUID(), role: 'you', at: Date.now(), text: g.feedback })
  nextTurn(p)
  return p
}

export function buildReviewedMap(project: Project): Project {
  const p = structuredClone(project)
  const g = p.live?.setup?.guide
  if (!g || nextBranch(g) || p.live?.map !== 'choosing') return project
  g.writing = true
  nextTurn(p)
  return p
}

export function splitPrompt(g: GuidedSetup, kind: 'repo' | 'idea', dir: string) {
  const node = nextBranch(g)
  const outline = g.nodes.map((n) => readmeOf(n.id) + '\t' + n.name).join('\n')
  const context = [
    'Project description from the user:', g.about,
    'Current tree (README path and exact title, in sibling order):', outline,
  ]
  if (g.writing) return [
    'Write the reviewed tree.', ...context, `The plan is the folder ${dir}`,
    'Create one README per listed path with its exact heading. Keep sibling order by setting order: [full child paths] in each parent’s frontmatter. Create no other nodes, including shared nodes. The list is the complete approved hierarchy.',
    kind === 'repo' ? 'Read the actual code and write each node as short bullets on its concrete behavior.' : 'Write the intended behavior from the conversation as short bullets. Record undecided points as "? " bullets.',
    g.error && 'Correct the previous attempt: ' + g.error,
  ].filter(Boolean).join('\n')
  if (!node) throw new Error('Choose a branch before asking for suggestions')
  return [
    'Review one branch read-only. Leave all files untouched; do not dispatch work.', ...context,
    kind === 'repo' ? 'Inspect the repository, including representative files for the current branch. Ground suggestions in the code and the user’s description.' : 'Use the user’s idea and the conversation to suggest planned work areas.',
    'Branch to split: ' + node.id, 'Branch title: ' + node.name,
    g.feedback && 'User feedback: ' + g.feedback,
    'Consider only the immediate children of this branch. Briefly explain the evidence or tradeoff, then give two or three distinct useful splits when possible. For each alternative, write @split <short perspective>. For each child write @child <display name>, then @description <one short sentence describing what belongs here> on the next line. Do not propose grandchildren here.',
    'If this is already a useful leaf, explain why and end with @leaf. If you need clarification, end with @ask <one focused question>. Use plain text, no code fences.',
  ].filter(Boolean).join('\n')
}

export function checkReviewedTree(g: GuidedSetup, files: PlanFile[]) {
  const actual = treeFromFiles(files).areas
  const expected = new Set(g.nodes.map((n) => readmeOf(n.id)))
  if (files.length !== expected.size || files.some((f) => !expected.has(f.path))) return 'Write exactly the README paths in the approved tree.'
  for (const node of g.nodes) {
    const area = actual.find((a) => a.id === node.id)
    if (area?.name !== node.name || area.parent !== node.parent) return 'Keep the approved name and parent for ' + node.name + '.'
    const children = g.nodes.filter((n) => n.parent === node.id)
    if (actual.filter((a) => a.parent === node.id).some((a, i) => a.id !== children[i]?.id)) return 'Keep the approved child order under ' + node.name + '.'
  }
}
