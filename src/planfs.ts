// Markdown node files in the app-owned plan folder. Folder nesting defines parentage.
import type { Area, Item, LinkGroup, SystemVariation } from './model.ts'

export type PlanFile = { path: string; text: string }
export const ROOT = '.'

export const PLAN_FORMAT = [
  'Each tree has a named root folder. Its README.md describes the root. A child lives in a subfolder of its parent and has its own README.md. Use short kebab-case folder names. Never move or rename a tree root folder. Start a new tree, as trees/<name>/README.md, only when the user asks for one. All trees share one canvas and every node has exactly one home. When a node in one tree concerns a node in another, such as a screen that shows a game rule, link to it under ## Relationships. Never copy the other decision.',
  'Write a # title, a short description, and a ## Notes list. Keep each decision on its owning node. Keep unresolved questions in the planner conversation.',
  'For an agreed shared default, choose the lowest parent where it applies. Give the system one child folder there with YAML frontmatter shared: true. Its README holds the common rules. All sections are flat and always visible on their owner card. Write component details directly into the section description or Notes. Never create subsections. Keep the section folder ID stable for links and edits. Ordinary children, including future children, inherit it through their branch. Shared definitions start a separate scope.',
  'For a local rule or one shared by specific participants, use section: true instead of shared: true. Its owner is its parent folder. Under ## Relationships use ### applies to and exact target ID bullets for each confirmed participant. This targets only the named nodes, including across branches. A section with no targets describes the owner alone. Preserve the difference between a confirmed participant and a hypothetical one.',
  'Store only differences on participating children. A Markdown heading "## Adds to [[exact/system/folder]]" introduces local details. "## Overrides [[exact/system/folder]]" gives a replacement for the inherited rule at this branch. "## Excludes [[exact/system/folder]]" opts the branch out, with the reason below. Use at most one such heading per system per node. A descendant can explicitly re-enable an excluded system with Overrides. With no variation, the default applies. Never copy inherited text or add manual inheritance links.',
  'A repeated local decision suggests a shared default. Unless the user has already approved that scope, flag a conflict in the proposal and ask whether it should apply to all current and future children of the proposed owner or stay local. After approval move the common rule once, preserving local differences, opt-outs and links to the decision.',
  'Record each relationship once, in the source node README under ## Relationships. Use a ### heading with a specific verb phrase read from source to target (for example, "schedules" or "sets the lending limit for"), then one bullet per target using its exact project-relative folder ID: - [[trees/people/borrowing]]. Follow the link in either direction when checking a proposal. Skip links that only repeat folder containment. Update links when the user changes how nodes interact.',
  'Create a node only when the user describes a distinct concept with its own details. A single fact can stay a note. Leave unspecified parts blank.',
].join('\n')

// ─── Frontmatter (older files may still have it; it is skipped) ─────────────

export function splitFrontmatter(text: string): { fm: string; body: string } {
  const norm = text.replace(/\r\n/g, '\n')
  const f = /^---\n([\s\S]*?)\n---\n?/.exec(norm)
  return f ? { fm: f[1], body: norm.slice(f[0].length) } : { fm: '', body: norm }
}

/** Path of a node's README.md inside the plan folder. */
export const readmeOf = (dir: string) => (dir === ROOT ? 'README.md' : dir + '/README.md')

/** Resolve a relative path from a node's folder inside the plan, or undefined if it escapes the root. */
export function resolvePlanPath(fromDir: string, rel: string): string | undefined {
  const clean = rel.trim().split(/[?#]/)[0]
  if (!clean || /^[a-z]+:/i.test(clean) || clean.startsWith('/')) return undefined
  const parts = (fromDir === ROOT ? [] : fromDir.split('/')).concat(clean.split('/'))
  const out: string[] = []
  for (const s of parts) {
    if (s === '..') {
      if (!out.length) return undefined
      out.pop()
    } else if (s && s !== '.') out.push(s)
  }
  return out.join('/')
}

/** Resolve a relative markdown link like [Payments](../payments/) to a node. */
export function resolveNodeLink(href: string, fromDir: string, areas: { id: string; name: string }[]): { id: string; name: string } | undefined {
  const clean = href.trim().split(/[?#]/)[0]
  if (!clean || /^[a-z]+:/i.test(clean) || clean.startsWith('/')) return undefined
  const trimmed = clean.replace(/\/?README\.md$/i, '').replace(/\/+$/, '')
  const resolved = trimmed ? resolvePlanPath(fromDir, trimmed) : fromDir === ROOT ? '' : fromDir
  if (resolved === undefined) return undefined
  const id = resolved || ROOT
  return areas.find((a) => a.id === id)
}

export const slug = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 40) || 'node'

// ─── Tags ───────────────────────────────────────────────────────────────────

/** [[Name]] or [[Name|shown text]]. */
export const WIKI = /\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g
export const tagRefs = (text: string) => [...text.matchAll(WIKI)].map((m) => m[1].trim()).filter(Boolean)
/** A note's words without the brackets. */
export const plainText = (text: string) => text.replace(WIKI, (_m, name: string, shown?: string) => (shown ?? name).trim()).replace(/\s+/g, ' ').trim()
/** A note's words without the tags at its end ("Tantrums fire events [[Event bus]]" → "Tantrums fire events"). */
export const noteWords = (text: string) => plainText(text.replace(/(\s*\[\[[^\]\n]+\]\])+\s*$/, '')) || plainText(text)
/** What identifies a note across edits: its words, with every tag left out. */
const noteKey = (it: Item) => it.kind + ':' + text0(it.text)
const text0 = (text: string) => text.replace(WIKI, ' ').replace(/\s+/g, ' ').trim().toLowerCase()

// ─── One node ───────────────────────────────────────────────────────────────

export type ParsedNode = {
  shared?: boolean
  section?: boolean
  variations?: SystemVariation[]
  dir: string
  name: string
  summary: string
  items: Item[]
  /** Raw references under ## Connections by ### group ('' before any heading), resolved against the other nodes later. */
  groups: { name: string; refs: string[] }[]
  page: string
}
const fence = /^\s*(```|~~~)/
const SECTIONS: Record<string, 'notes' | 'open' | 'links'> = {
  notes: 'notes',
  details: 'notes',
  'open questions': 'open',
  questions: 'open',
  relationships: 'links',
  connections: 'links',
  links: 'links',
  related: 'links',
  categories: 'links',
  ideas: 'links',
}

/** Bullets of a list section; indented lines continue the bullet above. */
function bullets(lines: string[]) {
  const out: string[] = []
  for (const l of lines) {
    const b = /^\s{0,3}[-*+]\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(l)
    if (b) out.push(b[1].trim())
    else if (out.length && /^\s+\S/.test(l)) out[out.length - 1] += ' ' + l.trim()
  }
  return out.filter(Boolean)
}
const titleCase = (s: string) => (s ? s.replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase()) : 'Project')

/** What a Connections bullet points at: [[Name]], [Name](path/), or a bare name. */
function linkRefs(text: string): string[] {
  const wiki = tagRefs(text)
  if (wiki.length) return wiki
  const md = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(text)
  if (md) return ['path:' + md[2]]
  const bare = text.replace(/\s+[—–-]\s.*$/, '').trim()
  return bare ? [bare] : []
}

/** The lines of a Connections section split at its ### headings. */
function linkGroups(lines: string[]) {
  const out: { name: string; lines: string[] }[] = [{ name: '', lines: [] }]
  for (const l of lines) {
    const h = /^###\s+(.+?)\s*#*\s*$/.exec(l)
    if (h) out.push({ name: h[1].trim(), lines: [] })
    else out[out.length - 1].lines.push(l)
  }
  return out.map((g) => ({ name: g.name, refs: bullets(g.lines).flatMap(linkRefs) }))
}

/** Add refs to the group called `name`, merging groups that differ only in case. */
function addGroup<T>(groups: { name: string; refs: T[] }[], name: string, refs: T[]) {
  const at = groups.find((g) => g.name.toLowerCase() === name.toLowerCase())
  if (at) at.refs.push(...refs)
  else groups.push({ name, refs: [...refs] })
}

export function parseNode(dir: string, text: string): ParsedNode {
  const { body, fm } = splitFrontmatter(text)
  const lines = body.split('\n')
  const blocks: { title?: string; lines: string[] }[] = [{ lines: [] }]
  let inCode = false
  for (const l of lines) {
    if (fence.test(l)) inCode = !inCode
    if (!inCode && /^##\s+\S/.test(l) && !/^###/.test(l)) blocks.push({ title: l.replace(/^##\s+/, '').replace(/\s+#*\s*$/, '').trim(), lines: [] })
    else blocks[blocks.length - 1].lines.push(l)
  }
  const head = blocks[0].lines
  let i = 0
  while (i < head.length && !head[i].trim()) i++
  let name = ''
  if (i < head.length && /^#\s+\S/.test(head[i])) name = head[i++].replace(/^#\s+/, '').replace(/\s+#*\s*$/, '').trim()
  while (i < head.length && !head[i].trim()) i++
  const para: string[] = []
  while (i < head.length && head[i].trim() && !/^(#|```|~~~|[-*+]\s|\||<|!\[)/.test(head[i].trim())) para.push(head[i++].trim())
  const out: ParsedNode = { dir, name: name || titleCase(dir.split('/').pop() ?? ''), summary: para.join(' '), items: [], groups: [], page: '' }
  if (/^shared:[ \t]*true[ \t]*$/m.test(fm)) out.shared = true
  if (!out.shared && /^section:[ \t]*true[ \t]*$/m.test(fm)) out.section = true
  const add = (t: string, fallback: Item['kind']) => {
    let kind = fallback
    const open = /^\?\s*/.exec(t)
    if (open && open[0]) (kind = 'open'), (t = t.slice(open[0].length))
    if (!t.trim()) return
    const refs = tagRefs(t)
    if (kind === 'open') {
      const m = /^(.*?\?)\s*(?:—|–|-{1,2}|:)\s*(.+)$/.exec(t) ?? /^(.*?)\s+(?:—|–|--)\s+(.+)$/.exec(t)
      const item: Item = m ? { text: m[1].trim(), kind, options: m[2].split(/\s*\/\s*|\s*\|\s*/).filter(Boolean) } : { text: t.trim(), kind }
      if (refs.length) item.refs = refs
      out.items.push(item)
    } else out.items.push(refs.length ? { text: t, kind, refs } : { text: t, kind })
  }
  // Bullets right under the description are notes too.
  const rest = head.slice(i)
  for (const t of bullets(rest)) add(t, 'note')
  const restPage = rest.filter((l) => !/^\s{0,3}[-*+]\s/.test(l) && !/^\s+\S/.test(l)).join('\n').trim()
  const page: string[] = restPage ? [restPage] : []
  for (const b of blocks.slice(1)) {
    const variation = /^(Adds to|Overrides|Excludes)\s+\[\[([^\]|]+)\]\]$/i.exec(b.title!)
    if (variation) {
      const verb = variation[1].toLowerCase()
      const mode = verb === 'adds to' ? 'adds' : verb === 'overrides' ? 'overrides' : 'excludes'
      out.variations ??= []
      out.variations.push({ system: variation[2].trim(), mode, text: b.lines.join('\n').trim() })
      continue
    }
    const kind = SECTIONS[b.title!.toLowerCase()]
    if (kind === 'links') for (const g of linkGroups(b.lines)) addGroup(out.groups, g.name, g.refs)
    else if (kind) for (const t of bullets(b.lines)) add(t, kind === 'notes' ? 'note' : 'open')
    else page.push(`## ${b.title}\n\n${b.lines.join('\n').trim()}`.trim())
  }
  out.page = page.join('\n\n').trim()
  return out
}

// ─── The board ──────────────────────────────────────────────────────────────

const dirOf = (path: string) => path.replace(/\/?README\.md$/i, '') || ROOT

/** Turn a [[Name]], a folder name, or a path: reference into a node id. */
export function nodeResolver(nodes: { id: string; name: string }[]) {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const byName = new Map<string, string>()
  for (const n of nodes) byName.set(n.name.toLowerCase(), n.id)
  return (ref: string, from = ROOT): string | undefined => {
    if (ref.startsWith('path:')) return resolveNodeLink(ref.slice(5), from, nodes)?.id
    const r = ref.trim()
    if (!r) return
    if (byId.has(r)) return r
    const low = r.toLowerCase()
    if (byName.has(low)) return byName.get(low)
    const plain = r.replace(/^\.?\/+/, '').replace(/\/?README\.md$/i, '').replace(/\/+$/, '')
    if (byId.has(plain)) return plain
    const s = slug(r)
    if (byId.has(s)) return s
    for (const n of nodes) if (n.id.split('/').pop() === s) return n.id
  }
}

/** Read the folder into nodes. Node ids are folder paths ("." for the project). */
export function treeFromFiles(files: PlanFile[], prev: Area[] = [], now = Date.now()): { areas: Area[]; overview: string } {
  const parsed = files
    .filter((f) => /(^|\/)README\.md$/i.test(f.path) && !f.path.split('/').some((s) => s.startsWith('.')))
    .map((f) => parseNode(dirOf(f.path), f.text))
    .sort((a, b) => (a.dir === ROOT ? -1 : b.dir === ROOT ? 1 : a.dir.localeCompare(b.dir)))
  const resolve = nodeResolver(parsed.map((n) => ({ id: n.dir, name: n.name })))
  const old = new Map(prev.map((a) => [a.id, a]))
  const areas: Area[] = parsed.map((n) => {
    const ids = (refs: string[], includeRoot = false) => [...new Set(refs.map((r) => resolve(r, n.dir)).filter((x): x is string => !!x && x !== n.dir && (includeRoot || x !== ROOT)))]
    const groups: LinkGroup[] = n.groups.map((g) => ({ name: g.name, nodes: ids(g.refs, true) })).filter((g) => g.nodes.length)
    const items = n.items.map((it) => {
      const { refs, ...rest } = it
      const tags = refs ? ids(refs) : []
      return tags.length ? { ...rest, tags } : rest
    })
    return {
      id: n.dir,
      ...(n.shared ? { shared: true } : {}),
      ...(n.section ? { section: true } : {}),
      ...(n.variations ? { variations: n.variations } : {}),
      kind: n.dir === ROOT ? 'root' : 'node',
      name: n.name,
      summary: n.summary,
      items: items.length ? items : undefined,
      groups: groups.length ? groups : undefined,
      page: n.page || undefined,
      updated: old.get(n.dir)?.updated ?? now,
    }
  })
  return { areas, overview: parsed.find((n) => n.dir === ROOT)?.summary ?? '' }
}

/**
 * The file with [[name]] listed under ## Connections, in the ### group called `group` ('' for a plain
 * link above the groups). The section and the group are added if missing.
 */
export function connectInFile(text: string, name: string, group = ''): string {
  const g = group.trim()
  const parsed = parseNode('x', text)
  const have = parsed.groups.find((x) => x.name.toLowerCase() === g.toLowerCase())
  if (have?.refs.some((l) => l.toLowerCase() === name.toLowerCase())) return text
  const lines = text.replace(/\r\n/g, '\n').replace(/\n*$/, '').split('\n')
  const bullet = `- [[${name}]]`
  const at = lines.findIndex((l) => /^##\s+(relationships|connections|links|related|categories|ideas)\s*$/i.test(l.trim()))
  if (at < 0) return lines.join('\n') + `\n\n## Connections\n` + (g ? `\n### ${g}\n` : '') + bullet + '\n'
  let end = at + 1
  while (end < lines.length && !/^##\s+/.test(lines[end])) end++
  // Where the group's bullets end: the next ### (or the section end), before any blank lines.
  const close = (from: number, to: number) => {
    let i = from
    while (i < to && !/^###\s+/.test(lines[i])) i++
    while (i > from && !lines[i - 1].trim()) i--
    return i
  }
  if (!g) {
    lines.splice(close(at + 1, end), 0, bullet)
    return lines.join('\n') + '\n'
  }
  const head = lines.findIndex((l, i) => i > at && i < end && /^###\s+/.test(l) && l.replace(/^###\s+/, '').replace(/\s+#*\s*$/, '').trim().toLowerCase() === g.toLowerCase())
  if (head >= 0) lines.splice(close(head + 1, end), 0, bullet)
  else {
    let last = end
    while (last > at + 1 && !lines[last - 1].trim()) last--
    lines.splice(last, 0, '', `### ${g}`, bullet)
  }
  return lines.join('\n') + '\n'
}

// ─── What changed ───────────────────────────────────────────────────────────

/** What a turn changed in the plan, in words, from the nodes before and after it. */
export function planChanges(before: Area[], after: Area[]): string[] {
  const out: string[] = []
  const was = new Map(before.map((a) => [a.id, a]))
  const now = new Map(after.map((a) => [a.id, a]))
  const name = (id: string) => now.get(id)?.name ?? was.get(id)?.name ?? id
  const names = (ids: string[]) => ids.map(name).join(', ')
  for (const a of after) if (!was.has(a.id)) out.push(a.kind === 'root' ? `Described ${a.name}` : `Added ${a.name}`)
  for (const b of before) if (!now.has(b.id)) out.push(`Removed ${b.name}`)
  const linked = new Set<string>()
  const where = (a: Area, group: string) => (group ? `${a.name} › ${group}` : a.name)
  const pairs = (a?: Area) => (a?.groups ?? []).flatMap((g) => g.nodes.map((n) => ({ group: g.name, node: n, key: g.name.toLowerCase() + '\n' + n })))
  for (const a of after) {
    const b = was.get(a.id)
    if (!!b?.section !== !!a.section) out.push(a.section ? `Made ${a.name} a section` : `Made ${a.name} a node`)
    if (!!b?.shared !== !!a.shared) out.push(a.shared ? `Shared ${a.name} as a branch default` : `Stopped sharing ${a.name} as a default`)
    for (const variation of a.variations ?? []) {
      const prior = b?.variations?.find((v) => v.system === variation.system)
      if (prior?.mode !== variation.mode || prior.text !== variation.text) out.push(`${a.name} ${variation.mode} ${name(variation.system)}${variation.text ? ': ' + variation.text : ''}`)
    }
    for (const prior of b?.variations ?? []) {
      if (!a.variations?.some((v) => v.system === prior.system)) out.push(`Removed local rule for ${name(prior.system)} on ${a.name}`)
    }
    if (b && a.name !== b.name) out.push(`Renamed ${b.name} to ${a.name}`)
    else if (b && a.summary !== b.summary) out.push(`Updated ${a.name}`)
    const old = new Map((b?.items ?? []).map((it) => [noteKey(it), it]))
    const fresh = new Set((a.items ?? []).map(noteKey))
    for (const it of a.items ?? []) {
      const prior = old.get(noteKey(it))
      const tags = it.tags ?? []
      if (!prior) {
        const on = tags.length ? ` (${names(tags)})` : ''
        out.push(it.kind === 'open' ? `Open question on ${a.name}: ${noteWords(it.text)}` : `Noted on ${a.name}: ${noteWords(it.text)}${on}`)
      } else {
        const added = tags.filter((t) => !prior.tags?.includes(t))
        if (added.length) out.push(`Tagged “${noteWords(it.text)}” with ${names(added)}`)
      }
    }
    for (const it of b?.items ?? []) {
      if (fresh.has(noteKey(it))) continue
      out.push(it.kind === 'open' ? `Settled on ${a.name}: ${noteWords(it.text)}` : `Took off ${a.name}: ${noteWords(it.text)}`)
    }
    const had = new Set(pairs(b).map((x) => x.key))
    const has = new Set(pairs(a).map((x) => x.key))
    for (const { group, node, key } of pairs(a)) {
      if (had.has(key)) continue
      if (group) out.push(`Linked ${name(node)} under ${where(a, group)}`)
      else {
        // A plain link runs both ways: it is new only if neither side had it.
        const pair = [a.id, node].sort().join('\n')
        const back = was.get(node)?.groups?.some((g) => !g.name && g.nodes.includes(a.id))
        if (!back && !linked.has(pair)) out.push(`Connected ${a.name} and ${name(node)}`)
        linked.add(pair)
      }
    }
    if (b) for (const { group, node, key } of pairs(b)) if (!has.has(key) && now.has(node) && group) out.push(`Unlinked ${name(node)} from ${where(a, group)}`)
  }
  return out.slice(0, 30)
}

// ─── Where the folder lives ─────────────────────────────────────────────────

/** Read, write and snapshot a project's plan folder (electron/plan.cjs in the app; in memory for tests). */
export type DraftSeed = { base: string; edits: { path: string; text: string | null }[] }
export interface PlanStore {
  init(project: string, files?: PlanFile[]): Promise<{ dir: string }>
  read(project: string): Promise<PlanFile[]>
  write(project: string, path: string, data: { text?: string; bytes?: Uint8Array }): Promise<unknown>
  snapshot(project: string, message: string): Promise<string>
  readAt(project: string, commit: string): Promise<PlanFile[]>
  restore(project: string, commit: string): Promise<void>
  prepareDraft(project: string, message: string, work?: string, inherit?: DraftSeed, round?: number): Promise<{ base: string; dir: string; files: PlanFile[]; inherited: boolean }>
  readDraft(project: string, work?: string): Promise<PlanFile[]>
  /** Stale when an edited file, or one it depends on, has changed since `base`. */
  applyReview(project: string, base: string, edits: { path: string; text: string | null }[], depends: string[]): Promise<'applied' | 'stale'>
  watch?(project: string): Promise<void>
}

/** A plan folder held in memory, with snapshots. Tests use it; `files` is exposed so they can play an agent editing it. */
export function memoryPlan() {
  const files = new Map<string, Map<string, string>>()
  const snaps = new Map<string, PlanFile[]>()
  let n = 0
  const of = (project: string) => files.get(project) ?? files.set(project, new Map()).get(project)!
  const list = (project: string) => [...of(project)].filter(([k]) => /(^|\/)README\.md$/i.test(k)).map(([path, text]) => ({ path, text }))
  const store: PlanStore & { files: (project: string) => Map<string, string> } = {
    files: of,
    async init(project, seed) {
      if (seed && !list(project).length) for (const f of seed) of(project).set(f.path, f.text)
      return { dir: `/plans/${project}` }
    },
    async read(project) {
      return list(project)
    },
    async write(project, path, data) {
      of(project).set(path, data.text ?? '')
    },
    async snapshot(project) {
      const id = (++n).toString(16).padStart(7, '0')
      snaps.set(id, list(project))
      return id
    },
    async prepareDraft(project, message, work, inherit) {
      const base = await store.snapshot(project, message)
      const seed = list(project)
      const draft = new Map(seed.map(f => [f.path, f.text]))
      const inherited = !!inherit && JSON.stringify(snaps.get(inherit.base)) === JSON.stringify(seed)
      if (inherited) {
        for (const edit of inherit.edits) {
          if (edit.text === null) draft.delete(edit.path)
          else draft.set(edit.path, edit.text)
        }
      }
      const key = work ? project + '/' + work : project
      files.set('draft:' + key, draft)
      return { base, dir: '/drafts/' + key, files: seed, inherited }
    },
    async readDraft(project, work) { return list('draft:' + project + (work ? '/' + work : '')) },
    async applyReview(project, base, edits, depends) {
      const current = of(project)
      const original = new Map(snaps.get(base)?.map(f => [f.path, f.text]))
      if (edits.every(e => (current.get(e.path) ?? null) === e.text)) return 'applied'
      if ([...edits.map(e => e.path), ...depends].some(path => current.get(path) !== original.get(path))) return 'stale'
      for (const e of edits) {
        if (e.text === null) current.delete(e.path)
        else current.set(e.path, e.text)
      }
      return 'applied'
    },
    async readAt(_project, commit) {
      return snaps.get(commit) ?? []
    },
    async restore(project, commit) {
      const m = of(project)
      m.clear()
      for (const f of snaps.get(commit) ?? []) m.set(f.path, f.text)
    },
  }
  return store
}
