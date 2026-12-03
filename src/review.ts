import type { Area } from './model.ts'
import { isAsset, planChanges, readNodes, withoutStrayFiles } from './planfs.ts'
import type { DraftSeed, PlanFile } from './planfs.ts'
import { dependenciesOf } from './graph.ts'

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
  const kept = withoutStrayFiles(before, draft)
  return expected.size === kept.length && kept.every(f => expected.get(f.path) === f.text)
}

export function buildReview(base: string, before: PlanFile[], draft: PlanFile[], annotations: ReturnType<typeof readAnnotations>): Review {
  const old = new Map(before.map(f => [f.path, f.text]))
  const next = new Map(withoutStrayFiles(before, draft).map(f => [f.path, f.text]))
  const prior = new Map(readNodes(before).map(a => [a.id, a]))
  const areas = new Map(readNodes(draft).map(a => [a.id, a]))
  if (annotations.conflicts.some(c => !prior.has(c.node))) throw new Error('A conflict refers to an unknown node.')
  const edits: NodeEdit[] = []
  const ownerOf = (path: string) => {
    let dir = path
    while (dir.includes('/')) {
      dir = dir.slice(0, dir.lastIndexOf('/'))
      if (areas.has(dir) || prior.has(dir)) return dir
    }
    return '.'
  }
  for (const path of new Set([...next.keys(), ...old.keys()])) {
    if (next.get(path) === old.get(path)) continue
    const asset = isAsset(path)
    const node = asset ? ownerOf(path) : path.replace(/\/?README\.md$/i, '') || '.'
    const kind = !old.has(path) ? 'Add' : !next.has(path) ? 'Remove' : 'Change'
    if (!asset && node === '.') throw new Error('Each node needs its own folder.')
    const area = areas.get(node)
    const previous = prior.get(node)
    if (asset) {
      const owner = area ?? previous
      if (!owner) throw new Error('An image or visual must sit beside a node.')
      edits.push({ path, node, name: path.split('/').pop()!, kind, text: next.get(path) ?? null, ...(kind === 'Remove' ? { removedText: old.get(path) } : {}), detail: (/\.html$/i.test(path) ? 'Visual on ' : 'Image on ') + owner.name })
      continue
    }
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
    for (const id of dependenciesOf(readNodes(files), nodes)) needed.add(id)
  }
  return [...new Set([...before, ...current].map(f => f.path))].filter(path => needed.has(path.replace(/\/?README\.md$/i, '') || '.'))
}

/** Overlay only while inspecting a review. Include removed nodes so their rows have a destination. */
export function previewAreas(saved: Area[], review: Review): Area[] {
  const draft = review.edits.flatMap(edit => {
    const text = edit.text ?? edit.removedText
    return text === undefined || isAsset(edit.path) ? [] : [{ path: edit.path, text }]
  })
  const edited = new Set(review.edits.filter(e => !isAsset(e.path) && (e.text !== null || e.removedText !== undefined)).map(e => e.node))
  const unchanged = saved.filter(a => !edited.has(a.id))
  const refs = unchanged.map(a => ({ path: a.id === '.' ? 'README.md' : a.id + '/README.md', text: '# ' + a.name }))
  return [...unchanged, ...readNodes([...refs, ...draft]).filter(a => edited.has(a.id))]
}

/** The images and visuals a review would leave, plus any it removes so their cards still show them. */
export function previewAssets(saved: Record<string, string> = {}, review: Review): Record<string, string> {
  const out = { ...saved }
  for (const edit of review.edits) {
    const id = edit.text ?? edit.removedText
    if (isAsset(edit.path) && id !== undefined) out[edit.path] = id
  }
  return out
}

/** How each card in a preview is marked. A changed file is a change to its node. */
export const previewMarks = (review: Review): Map<string, NodeEdit['kind']> =>
  new Map([...review.edits].sort((a, b) => Number(isAsset(b.path)) - Number(isAsset(a.path))).map(e => [e.node, isAsset(e.path) ? 'Change' : e.kind]))
