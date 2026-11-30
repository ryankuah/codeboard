import type { Area } from './model.ts'
import { planChanges, treeFromFiles } from './planfs.ts'
import type { DraftSeed, PlanFile } from './planfs.ts'
import { dependenciesOf } from './links.ts'
import { treeOfNode } from './trees.ts'

export type Decision = { node: string; question: string; options: string[]; answer?: string }
export type NodeEdit = { path: string; text: string | null; removedText?: string; node: string; name: string; detail: string; kind: 'Add' | 'Change' | 'Remove' }
export type Review = {
  base: string
  steps: string[]
  edits: NodeEdit[]
  conflicts: Decision[]
  status: 'ready' | 'applied' | 'superseded' | 'stale' | 'discarded'
}
export const unresolved = (review: Review) => review.conflicts.filter(c => !c.answer?.trim()).length

/** The draft folder supplies the edits. Model annotations only describe them. */
export function readAnnotations(text: string) {
  const steps: string[] = []
  const details = new Map<string, string>()
  const conflicts: Decision[] = []
  let verdict: 'ready' | 'blocked' | undefined
  let answer = false
  const prose: string[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '@answer') { answer = true; continue }
    const match = /^\s*@(step|change|conflict|review)\b\s*(.*)$/.exec(line)
    if (!match) { prose.push(line); continue }
    const [, tag] = match
    const value = match[2].trim()
    if (tag === 'review') {
      if (verdict || (value !== 'ready' && value !== 'blocked')) throw new Error('Invalid review status.')
      verdict = value
      continue
    }
    if (tag === 'step') {
      if (value) steps.push(value)
      continue
    }
    const data = JSON.parse(value)
    if (typeof data?.node !== 'string') throw new Error('A review row has no node.')
    if (tag === 'change') {
      if (typeof data.detail === 'string') details.set(data.node, data.detail)
    } else {
      if (typeof data.question !== 'string' || !data.question.trim() || !Array.isArray(data.options) || data.options.some((s: unknown) => typeof s !== 'string' || !s.trim())) throw new Error('Incomplete conflict.')
      conflicts.push({ node: data.node, question: data.question, options: [...new Set<string>(data.options)] })
    }
  }
  return { answer, steps, conflicts, details, verdict, reply: prose.join('\n').trim() }
}

/** A follow-up question may start with another request's unaccepted edits. */
export function unchangedDraft(before: PlanFile[], draft: PlanFile[], inherited?: DraftSeed) {
  const expected = new Map(before.map(f => [f.path, f.text]))
  for (const edit of inherited?.edits ?? []) {
    if (edit.text === null) expected.delete(edit.path)
    else expected.set(edit.path, edit.text)
  }
  return expected.size === draft.length && draft.every(f => expected.get(f.path) === f.text)
}

export function buildReview(base: string, before: PlanFile[], draft: PlanFile[], annotations: ReturnType<typeof readAnnotations>): Review {
  const old = new Map(before.map(f => [f.path, f.text]))
  const next = new Map(draft.map(f => [f.path, f.text]))
  const prior = new Map(treeFromFiles(before).areas.map(a => [a.id, a]))
  const areas = new Map(treeFromFiles(draft).areas.map(a => [a.id, a]))
  if (annotations.conflicts.some(c => !prior.has(c.node))) throw new Error('A conflict refers to an unknown rule.')
  const roots = new Set([...prior.keys()].map(treeOfNode))
  const started = new Set([...areas.keys()].filter(id => /^trees\/[^/]+$/.test(id)))
  const edits: NodeEdit[] = []
  for (const path of new Set([...next.keys(), ...old.keys()])) {
    if (next.get(path) === old.get(path)) continue
    const node = path.replace(/\/?README\.md$/i, '') || '.'
    const kind = !old.has(path) ? 'Add' : !next.has(path) ? 'Remove' : 'Change'
    if ((roots.size && !roots.has(treeOfNode(node)) && !started.has(treeOfNode(node))) || (kind === 'Remove' && roots.has(node))) throw new Error('Draft changes must stay inside a tree.')
    const area = areas.get(node)
    const previous = prior.get(node)
    const existingQuestions = new Set(previous?.items?.filter(i => i.kind === 'open').map(i => i.text))
    if (area?.items?.some(i => i.kind === 'open' && !existingQuestions.has(i.text))) throw new Error('New questions belong in the conversation.')
    const name = area?.name ?? previous!.name
    const fallback = kind === 'Change' && previous && area ? planChanges([previous], [area]).join(' · ') : ''
    const detail = annotations.details.get(node) || fallback || area?.summary || area?.items?.find(i => i.kind === 'note')?.text || ''
    edits.push({ path, node, name, kind, text: next.get(path) ?? null, ...(kind === 'Remove' ? { removedText: old.get(path) } : {}), detail })
  }
  if (annotations.verdict === 'blocked' && !annotations.conflicts.length) throw new Error('The planner flagged a conflict without identifying its rule.')
  if (edits.length && !annotations.conflicts.length && annotations.verdict !== 'ready') throw new Error('The planner did not complete its conflict check.')
  return { base, steps: annotations.steps, edits, conflicts: annotations.conflicts, status: 'ready' }
}

/** Files that must be unchanged for this proposal to still hold. Edits elsewhere leave it ready to apply. */
export function dependencyPaths(before: PlanFile[], current: PlanFile[], review: Review): string[] {
  const proposed = new Map(before.map(f => [f.path, f.text]))
  for (const edit of review.edits) {
    if (edit.text === null) proposed.delete(edit.path)
    else proposed.set(edit.path, edit.text)
  }
  const nodes = [...review.edits, ...review.conflicts].map(x => x.node)
  const after = [...proposed].map(([path, text]) => ({ path, text }))
  const needed = new Set<string>()
  // The current tree is included so a rule added since the proposal was drafted is also checked.
  for (const files of [before, current, after]) {
    for (const id of dependenciesOf(treeFromFiles(files).areas, nodes)) needed.add(id)
  }
  return [...new Set([...before, ...current].map(f => f.path))].filter(path => needed.has(path.replace(/\/?README\.md$/i, '') || '.'))
}

/** Overlay only while inspecting a review. Include removed nodes so their rows have a destination. */
export function previewAreas(saved: Area[], review: Review): Area[] {
  const draft = review.edits.flatMap(edit => {
    const text = edit.text ?? edit.removedText
    return text === undefined ? [] : [{ path: edit.path, text }]
  })
  const edited = new Set(review.edits.filter(e => e.text !== null || e.removedText !== undefined).map(e => e.node))
  const unchanged = saved.filter(a => !edited.has(a.id))
  const refs = unchanged.map(a => ({ path: a.id === '.' ? 'README.md' : a.id + '/README.md', text: '# ' + a.name }))
  return [...unchanged, ...treeFromFiles([...refs, ...draft]).areas.filter(a => edited.has(a.id))]
}
