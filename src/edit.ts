// Changes made by hand on the canvas, as file edits for PlanStore.edit.
import { isAsset, linkOf, nodeResolver, readmeOf, slug, readNodes } from './planfs.ts'
import type { PlanEdit, PlanFile } from './planfs.ts'

const fence = /^\s*(```|~~~)/
const NOTES = new Set(['notes', 'details', 'open questions', 'questions'])
const bullet = /^\s{0,3}[-*+]\s+(?:\[[ xX]\]\s+)?(.*)$/

/** The ## sections of a file as line ranges, ignoring headings inside code. */
function blocks(lines: string[]) {
  const out: { title: string; start: number; end: number }[] = []
  let inCode = false
  lines.forEach((l, i) => {
    if (fence.test(l)) inCode = !inCode
    if (!inCode && /^##\s+\S/.test(l) && !/^###/.test(l)) {
      if (out.length) out[out.length - 1].end = i
      out.push({ title: l.replace(/^##\s+/, '').replace(/\s+#*\s*$/, '').trim(), start: i, end: lines.length })
    }
  })
  return out
}

const linkLine = (title: string, note?: string) => `- [[${title}]]` + (note?.trim() ? ' — ' + note.trim() : '')

/** The file with a link to `title` under ## `relation`. The section goes at the end, with its line, if it is new. */
export function linkInFile(text: string, relation: string, title: string, note?: string, line?: string): string {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n*$/, '').split('\n')
  const at = blocks(lines).find(b => b.title.toLowerCase() === relation.trim().toLowerCase())
  if (!at) return [...lines, '', `## ${relation.trim()}`, ...(line?.trim() ? [line.trim()] : []), linkLine(title, note)].join('\n') + '\n'
  let end = at.end
  while (end > at.start + 1 && !lines[end - 1].trim()) end--
  lines.splice(end, 0, linkLine(title, note))
  return lines.join('\n') + '\n'
}

/** The file without the relationship bullets that point at a node. */
export function unlinkInFile(text: string, points: (ref: string) => boolean): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const drop = new Set<number>()
  for (const b of blocks(lines)) {
    if (NOTES.has(b.title.toLowerCase())) continue
    for (let i = b.start + 1; i < b.end; i++) {
      const m = bullet.exec(lines[i])
      const ref = m && linkOf(m[1].trim())?.ref
      if (!ref || !points(ref)) continue
      drop.add(i)
      for (let j = i + 1; j < b.end && /^\s+\S/.test(lines[j]) && !bullet.test(lines[j]); j++) drop.add(j)
    }
  }
  return drop.size ? lines.filter((_, i) => !drop.has(i)).join('\n') : text
}

/** The file with links and relationship headings naming `from` renamed to `to`. */
export function renameInFile(text: string, from: string, to: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const same = (s: string) => s.trim().toLowerCase() === from.trim().toLowerCase()
  for (const b of blocks(lines)) {
    if (NOTES.has(b.title.toLowerCase())) continue
    if (same(b.title)) lines[b.start] = '## ' + to
    for (let i = b.start + 1; i < b.end; i++) {
      lines[i] = lines[i].replace(/\[\[([^\]\n|]+)(\|[^\]\n]+)?\]\]/g, (all, name: string, shown = '') => same(name) ? `[[${to}${shown}]]` : all)
    }
  }
  return lines.join('\n')
}

const nodeText = (title: string, description?: string) => `# ${title.trim()}\n` + (description?.trim() ? `\n${description.trim()}\n` : '')

function freeId(title: string, taken: Set<string>) {
  const base = slug(title)
  let id = base
  for (let n = 2; taken.has(id); n++) id = base + '-' + n
  return id
}

function plan(files: PlanFile[]) {
  const areas = readNodes(files)
  const text = new Map(files.map(f => [f.path, f.text]))
  const resolve = nodeResolver(areas.map(a => ({ id: a.id, name: a.name })))
  const taken = new Set([...areas.map(a => a.id), ...files.map(f => f.path.split('/')[0])])
  return { areas, text, resolve, taken }
}

/** A node nothing links to yet. */
export function createNode(files: PlanFile[], title: string, description?: string): { id: string; changes: PlanEdit[] } {
  const { taken, resolve } = plan(files)
  const existing = resolve(title)
  if (existing) return { id: existing, changes: [] }
  const id = freeId(title, taken)
  return { id, changes: [{ path: readmeOf(id), before: null, text: nodeText(title, description) }] }
}

/**
 * Link a node from `from` under `relation`, creating the node when no node has that title,
 * and the relationship's category node when none exists.
 */
export function linkNode(files: PlanFile[], from: string, relation: string, title: string,
  options: { description?: string; note?: string; line?: string } = {}): { id: string; changes: PlanEdit[] } {
  const { text, resolve, taken, areas } = plan(files)
  const changes: PlanEdit[] = []
  const pending = new Map<string, string>()
  const source = readmeOf(from)
  const before = text.get(source)
  if (before === undefined) throw new Error('This node no longer exists.')
  let id = resolve(title)
  if (id === from) throw new Error('A node cannot link to itself.')
  if (!id) {
    id = freeId(title, taken)
    taken.add(id)
    pending.set(readmeOf(id), nodeText(title, options.description))
  }
  const name = areas.find(a => a.id === id)?.name ?? title.trim()
  if (!resolve(relation) && slug(relation) !== slug(title)) {
    const category = freeId(relation, taken)
    pending.set(readmeOf(category), nodeText(relation))
  }
  const already = areas.find(a => a.id === from)?.relations?.find(r => r.name.toLowerCase() === relation.trim().toLowerCase())?.links.some(l => l.node === id)
  if (!already) changes.push({ path: source, before, text: linkInFile(before, relation, name, options.note, options.line) })
  for (const [path, value] of pending) changes.push({ path, before: null, text: value })
  return { id, changes }
}

/** Save a node's file by hand. A new title is carried into every link and relationship heading that used the old one. */
export function saveNode(files: PlanFile[], id: string, next: string): PlanEdit[] {
  const { text, areas } = plan(files)
  const path = readmeOf(id)
  const before = text.get(path)
  if (before === undefined) throw new Error('This node no longer exists.')
  const old = areas.find(a => a.id === id)!.name
  const name = readNodes([{ path, text: next }])[0]?.name ?? old
  const changes: PlanEdit[] = [{ path, before, text: next }]
  if (name !== old) {
    for (const f of files) {
      if (f.path === path || isAsset(f.path)) continue
      const renamed = renameInFile(f.text, old, name)
      if (renamed !== f.text) changes.push({ path: f.path, before: f.text, text: renamed })
    }
  }
  return changes
}

/** Remove a node, the files beside it, and every link to it. */
export function deleteNode(files: PlanFile[], id: string): PlanEdit[] {
  const { resolve } = plan(files)
  const folders = new Set(files.filter(f => /(^|\/)README\.md$/i.test(f.path)).map(f => f.path.replace(/\/?README\.md$/i, '')))
  const owner = (path: string) => {
    let dir = path.slice(0, path.lastIndexOf('/'))
    while (dir && !folders.has(dir)) dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : ''
    return dir
  }
  const changes: PlanEdit[] = []
  for (const f of files) {
    if (f.path === readmeOf(id) || (isAsset(f.path) && owner(f.path) === id)) { changes.push({ path: f.path, before: f.text, text: null }); continue }
    if (isAsset(f.path)) continue
    const from = f.path.replace(/\/?README\.md$/i, '')
    const next = unlinkInFile(f.text, ref => resolve(ref, from) === id)
    if (next !== f.text) changes.push({ path: f.path, before: f.text, text: next })
  }
  return changes
}
