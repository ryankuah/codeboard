// Markdown node files in the app-owned plan folder. Each node is a folder; its ## sections are its relationships.
import { Lexer, walkTokens } from 'marked'
import type { Area, Item, Link, Relation } from './model.ts'

/** A README with its text, or an image or HTML visual beside one with its content id. */
export type PlanFile = { path: string; text: string }
export const ROOT = '.'

export const PLAN_FORMAT = [
  'The plan is a set of nodes joined by named relationships. Each node is a folder directly inside the plan folder with its own README.md. Use a short kebab-case folder name and never rename or move a folder. Give every node a unique title. Folders are never nested.',
  'A node README has a # title, a short description, optional ## Notes bullets, then one ## section per relationship.',
  'Every ## heading other than Notes is a relationship. Its heading is the name of the category the linked nodes are to this node, such as Phases of life, Game systems, Story arcs or Inventory. Never use a verb or a vague phrase such as "relates to", "gives to", "uses", "links" or "references". Each category is itself a node: if no node has that exact title, create one with a short description of the category. Reuse an existing category instead of a near synonym.',
  'Under a relationship heading write one short line saying what the category means for this node, then one bullet per linked node using its exact title: - [[Title]]. Add " — note" after the link only when the link needs to say how the two connect, for example - [[Blankie]] — added to your items. Bullets are shown in the order written.',
  'Any node can be linked from any number of nodes, under any category. Write each link once, on the node it starts from, and never write the reverse link. The app shows a category node together with every node that uses it as a relationship.',
  'Nothing is inherited. When a node uses something, link it. Do not repeat another node\'s decisions; link to the node that owns them.',
  'Create a node only when the user describes a distinct concept with its own details. A single fact can stay a note or a link note. Leave unspecified parts blank. Link every new node from at least one existing node unless it starts a new top-level idea.',
  'A node can show images and HTML visuals. Put the file in the node\'s folder and embed it on its own line under the description as ![Short title](file.png) or ![Short title](file.html). Do not put it under a ## section. Images are png, jpg, gif, webp, avif or svg, up to 10 MB. Keep existing embeds unless the user changes them, and remove the file when you remove its last embed. A file nothing embeds is ignored.',
  'Make an HTML visual when the user asks for one, or when a decision is easier to see than to read, such as a chart, flow, timeline, layout or screen mockup. The decision itself still goes in the description or Notes. A visual is one self-contained .html file up to 512 KB with inline <style> and <script>. It has no network, storage or access to other files, so use inline SVG or data: URLs, never a CDN, remote font or relative path. It shows in a frame about 490px wide and can be opened larger, so use fluid widths. Give charts a fixed pixel height and let content set the page height. Never use vh units or height: 100% on html or body. The frame already supplies the dark card behind it, so leave html, body and the outer element without a background, border, title or outer padding. Use these CSS variables instead of fixed colors: --background, --foreground, --card, --muted, --muted-foreground, --border, --primary, --primary-foreground, --accent, --accent-foreground, --destructive, --warning, --success, --info, --code-background, --chart-1 to --chart-6, --radius, --font-sans, --font-mono.',
].join('\n')

/** Path of a node's README.md inside the plan folder. */
export const readmeOf = (dir: string) => (dir === ROOT ? 'README.md' : dir + '/README.md')

// ─── Images and HTML visuals ────────────────────────────────────────────────

export const isAsset = (path: string) => /\.(png|jpe?g|gif|webp|avif|svg|html)$/i.test(path)
const isReadme = (path: string) => /(^|\/)README\.md$/i.test(path)
/** An embed alone on its line. */
const EMBED_LINE = /^!\[[^\]\n]*\]\([^)\n]+\)\s*$/

/** The plan path of an embedded file, or undefined if it is not in the plan. */
export function resolveAsset(href: string, fromDir: string, assets: Record<string, string>): string | undefined {
  let decoded = href
  try { decoded = decodeURI(href) } catch { /* Use it as written. */ }
  return [href, decoded].map(h => resolvePlanPath(fromDir, h)).find(path => path !== undefined && Object.hasOwn(assets, path))
}

export const assetsOf = (files: PlanFile[]): Record<string, string> =>
  Object.fromEntries(files.filter(f => isAsset(f.path)).map(f => [f.path, f.text]))

/** Drop files a draft added but never embeds, such as an agent's scratch output. */
export function withoutStrayFiles(before: PlanFile[], draft: PlanFile[]): PlanFile[] {
  const old = new Set(before.map(f => f.path))
  const assets = assetsOf(draft)
  const used = new Set<string | undefined>()
  for (const f of draft) if (isReadme(f.path)) walkTokens(Lexer.lex(f.text), token => {
    if (token.type === 'image') used.add(resolveAsset(token.href, dirOf(f.path), assets))
  })
  return draft.filter(f => !isAsset(f.path) || old.has(f.path) || used.has(f.path))
}

/** The file with embeds added under the description. */
export function embedInFile(text: string, embeds: { title: string; file: string }[]): string {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n*$/, '').split('\n')
  let at = lines.length
  let inCode = false
  for (let i = 0; i < lines.length; i++) {
    if (fence.test(lines[i])) inCode = !inCode
    else if (!inCode && /^##\s+\S/.test(lines[i])) { at = i; break }
  }
  const head = lines.slice(0, at).join('\n').trimEnd()
  const added = embeds.map(e => `![${e.title.replace(/[[\]\\\n]/g, ' ').trim()}](${e.file})`).join('\n\n')
  const rest = lines.slice(at).join('\n')
  return [head, added, rest].filter(Boolean).join('\n\n') + '\n'
}

/** A file name for an added file that is not taken in the node's folder. */
export function assetName(name: string, taken: (file: string) => boolean): string {
  const dot = name.lastIndexOf('.')
  const base = slug(name.slice(0, dot))
  const ext = name.slice(dot).toLowerCase()
  let file = base + ext
  for (let n = 2; taken(file); n++) file = base + '-' + n + ext
  return file
}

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
  dir: string
  name: string
  summary: string
  items: Item[]
  /** Each ## section other than Notes, with raw references resolved against the other nodes later. */
  relations: { name: string; line: string; refs: { ref: string; note?: string }[] }[]
  page: string
}
const fence = /^\s*(```|~~~)/
const NOTES: Record<string, Item['kind']> = { notes: 'note', 'open questions': 'open' }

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

/** What a relationship bullet points at, and its note: [[Title]] — note, [Title](path/) — note, or Title — note. */
export function linkOf(text: string): { ref: string; note?: string } | undefined {
  const wiki = /^\[\[([^\]\n|]+)(?:\|[^\]\n]+)?\]\]\s*(.*)$/.exec(text)
  const md = /^\[[^\]]+\]\(([^)\s]+)\)\s*(.*)$/.exec(text)
  const bare = /^(.*?)\s+[—–-]\s+(.*)$/.exec(text)
  const [ref, rest] = wiki ? [wiki[1], wiki[2]] : md ? ['path:' + md[1], md[2]] : bare ? [bare[1], bare[2]] : [text, '']
  const note = rest.replace(/^[—–:-]+\s*/, '').trim()
  return ref.trim() ? { ref: ref.trim(), ...(note ? { note } : {}) } : undefined
}

export function parseNode(dir: string, text: string): ParsedNode {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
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
  const out: ParsedNode = { dir, name: name || titleCase(dir.split('/').pop() ?? ''), summary: para.join(' '), items: [], relations: [], page: '' }
  const add = (t: string, fallback: Item['kind']) => {
    let kind = fallback
    const open = /^\?\s*/.exec(t)
    if (open && open[0]) (kind = 'open'), (t = t.slice(open[0].length))
    if (!t.trim()) return
    if (kind === 'open') {
      const m = /^(.*?\?)\s*(?:—|–|-{1,2}|:)\s*(.+)$/.exec(t) ?? /^(.*?)\s+(?:—|–|--)\s+(.+)$/.exec(t)
      out.items.push(m ? { text: m[1].trim(), kind, options: m[2].split(/\s*\/\s*|\s*\|\s*/).filter(Boolean) } : { text: t.trim(), kind })
    } else out.items.push({ text: t, kind })
  }
  // Bullets right under the description are notes too.
  const rest = head.slice(i)
  for (const t of bullets(rest)) add(t, 'note')
  const restPage = rest.filter((l) => !/^\s{0,3}[-*+]\s/.test(l) && !/^\s+\S/.test(l)).join('\n').trim()
  const page: string[] = restPage ? [restPage] : []
  for (const b of blocks.slice(1)) {
    page.push(...b.lines.filter(l => EMBED_LINE.test(l)))
    const kind = NOTES[b.title!.toLowerCase()]
    if (kind) { for (const t of bullets(b.lines)) add(t, kind); continue }
    const line = b.lines.filter(l => l.trim() && !EMBED_LINE.test(l) && !/^\s{0,3}[-*+]\s/.test(l) && !/^\s+\S/.test(l) && !fence.test(l))
      .map(l => l.replace(/^#+\s+/, '').trim()).join(' ')
    const refs = bullets(b.lines).flatMap(t => linkOf(t) ?? [])
    const same = out.relations.find(r => r.name.toLowerCase() === b.title!.toLowerCase())
    if (same) { same.refs.push(...refs); if (!same.line) same.line = line }
    else out.relations.push({ name: b.title!, line, refs })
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

/** Read the folder into nodes. Node ids are folder paths. */
export function readNodes(files: PlanFile[], prev: Area[] = [], now = Date.now()): Area[] {
  const parsed = files
    .filter((f) => isReadme(f.path) && !f.path.split('/').some((s) => s.startsWith('.')))
    .map((f) => parseNode(dirOf(f.path), f.text))
    .sort((a, b) => (a.dir === ROOT ? -1 : b.dir === ROOT ? 1 : a.dir.localeCompare(b.dir)))
  const resolve = nodeResolver(parsed.map((n) => ({ id: n.dir, name: n.name })))
  const old = new Map(prev.map((a) => [a.id, a]))
  return parsed.map((n): Area => {
    const relations: Relation[] = n.relations.map((r) => {
      const seen = new Set<string>()
      const links: Link[] = r.refs.flatMap(({ ref, note }) => {
        const node = resolve(ref, n.dir)
        if (!node || node === n.dir || seen.has(node)) return []
        seen.add(node)
        return [note ? { node, note } : { node }]
      })
      const type = resolve(r.name, n.dir)
      return { name: r.name, ...(type ? { type } : {}), ...(r.line ? { line: r.line } : {}), links }
    })
    return {
      id: n.dir,
      name: n.name,
      summary: n.summary,
      items: n.items.length ? n.items : undefined,
      relations: relations.length ? relations : undefined,
      page: n.page || undefined,
      updated: old.get(n.dir)?.updated ?? now,
    }
  })
}

// ─── What changed ───────────────────────────────────────────────────────────

/** What a turn changed in the plan, in words, from the nodes before and after it. */
export function planChanges(before: Area[], after: Area[]): string[] {
  const out: string[] = []
  const was = new Map(before.map((a) => [a.id, a]))
  const now = new Map(after.map((a) => [a.id, a]))
  const name = (id: string) => now.get(id)?.name ?? was.get(id)?.name ?? id
  for (const a of after) if (!was.has(a.id)) out.push(`Added ${a.name}`)
  for (const b of before) if (!now.has(b.id)) out.push(`Removed ${b.name}`)
  const facts = (a?: Area) => (a?.relations ?? []).flatMap((r) => r.links.map((l) => ({ relation: r.name, ...l, key: r.name.toLowerCase() + '\n' + l.node })))
  for (const a of after) {
    const b = was.get(a.id)
    if (b && a.name !== b.name) out.push(`Renamed ${b.name} to ${a.name}`)
    else if (b && a.summary !== b.summary) out.push(`Updated ${a.name}`)
    const old = new Map((b?.items ?? []).map((it) => [noteKey(it), it]))
    const fresh = new Set((a.items ?? []).map(noteKey))
    for (const it of a.items ?? []) {
      if (old.has(noteKey(it))) continue
      out.push(it.kind === 'open' ? `Open question on ${a.name}: ${noteWords(it.text)}` : `Noted on ${a.name}: ${noteWords(it.text)}`)
    }
    for (const it of b?.items ?? []) {
      if (fresh.has(noteKey(it))) continue
      out.push(it.kind === 'open' ? `Settled on ${a.name}: ${noteWords(it.text)}` : `Took off ${a.name}: ${noteWords(it.text)}`)
    }
    const had = new Map(facts(b).map((x) => [x.key, x]))
    const has = new Set(facts(a).map((x) => x.key))
    for (const fact of facts(a)) {
      const prior = had.get(fact.key)
      if (!prior) out.push(`Linked ${name(fact.node)} under ${a.name} › ${fact.relation}`)
      else if ((prior.note ?? '') !== (fact.note ?? '')) out.push(`Updated the link from ${a.name} to ${name(fact.node)}`)
    }
    for (const fact of facts(b)) if (!has.has(fact.key) && now.has(fact.node)) out.push(`Unlinked ${name(fact.node)} from ${a.name} › ${fact.relation}`)
  }
  return out.slice(0, 30)
}

// ─── What has been built ────────────────────────────────────────────────────

/**
 * A plan linked to a project folder records which nodes have been built: the git content id each node's README
 * had when it was built (`built`), next to what each README is now (`current`). Unlinked plans have no folder.
 */
export type Implementation = { folder?: string; built: Record<string, string>; current: Record<string, string> }
export type BuildState = 'implemented' | 'changed' | 'new'
export const BUILD_LABEL: Record<BuildState, string> = { implemented: 'Implemented', changed: 'Changed since implemented', new: 'Not implemented' }

/** Whether each node was built as it reads now, has changed since, or was never built. Empty for unlinked plans. */
export function buildStates(impl?: Implementation): Map<string, BuildState> {
  const out = new Map<string, BuildState>()
  if (!impl?.folder) return out
  for (const [node, id] of Object.entries(impl.current)) {
    const built = Object.hasOwn(impl.built, node) ? impl.built[node] : undefined
    out.set(node, built === undefined ? 'new' : built === id ? 'implemented' : 'changed')
  }
  return out
}

// ─── Where the folder lives ─────────────────────────────────────────────────

/** Read, write and snapshot a project's plan folder (electron/plan.cjs in the app; in memory for tests). */
export type DraftSeed = { base: string; edits: { path: string; text: string | null }[] }
export interface PlanStore {
  init(project: string, files?: PlanFile[]): Promise<{ dir: string }>
  read(project: string): Promise<PlanFile[]>
  write(project: string, path: string, data: { text: string }): Promise<unknown>
  /** Add files beside a README and replace its text, unless it no longer reads `before`. */
  attach(project: string, path: string, change: { before: string; text: string; files: { name: string; bytes: Uint8Array }[] }): Promise<unknown>
  snapshot(project: string, message: string): Promise<string>
  readAt(project: string, commit: string): Promise<PlanFile[]>
  prepareDraft(project: string, message: string, work?: string, inherit?: DraftSeed, round?: number): Promise<{ base: string; dir: string; files: PlanFile[]; inherited: boolean }>
  readDraft(project: string, work?: string): Promise<PlanFile[]>
  /** Stale when an edited file, or one it depends on, has changed since `base`. Applied returns the snapshot after it. */
  applyReview(project: string, base: string, edits: { path: string; text: string | null }[], depends: string[]): Promise<{ status: 'applied' | 'stale'; base?: string }>
  watch?(project: string): Promise<void>
  /** Write or remove node files by hand, unless one no longer reads `before` (null: does not exist). */
  edit(project: string, changes: PlanEdit[], message: string): Promise<unknown>
  implementation?(project: string): Promise<Implementation>
  /** Record nodes as built as they read now, or as not built. */
  markImplemented?(project: string, nodes: string[], built?: boolean): Promise<Implementation>
}
export type PlanEdit = { path: string; before: string | null; text: string | null }

/** A plan folder held in memory, with snapshots. Tests use it; `files` is exposed so they can play an agent editing it. */
export function memoryPlan() {
  const files = new Map<string, Map<string, string>>()
  const snaps = new Map<string, PlanFile[]>()
  let n = 0
  const of = (project: string) => files.get(project) ?? files.set(project, new Map()).get(project)!
  const list = (project: string) => [...of(project)].filter(([k]) => isReadme(k) || isAsset(k)).map(([path, text]) => ({ path, text }))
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
      of(project).set(path, data.text)
    },
    async attach(project, path, { before, text, files }) {
      if (of(project).get(path) !== before) throw new Error('This node changed. Add the file again.')
      for (const f of files) of(project).set(path.replace(/README\.md$/i, '') + f.name, 'id-' + f.name)
      of(project).set(path, text)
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
      if (!edits.every(e => (current.get(e.path) ?? null) === e.text)) {
        if ([...edits.map(e => e.path), ...depends].some(path => current.get(path) !== original.get(path))) return { status: 'stale' }
        for (const e of edits) {
          if (e.text === null) current.delete(e.path)
          else current.set(e.path, e.text)
        }
      }
      return { status: 'applied', base: await store.snapshot(project, 'Apply reviewed plan') }
    },
    async edit(project, changes) {
      const m = of(project)
      if (changes.some(c => (m.get(c.path) ?? null) !== c.before)) throw new Error('This node changed. Try again.')
      for (const c of changes) {
        if (c.text === null) m.delete(c.path)
        else m.set(c.path, c.text)
      }
    },
    async readAt(_project, commit) {
      return snaps.get(commit) ?? []
    },
  }
  return store
}
