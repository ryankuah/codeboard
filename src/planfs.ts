// The plan is a folder: one folder per node, the node itself in its README.md, child nodes in
// subfolders, and anything the node shows (images, .html visualizations) beside it. Agents read and
// edit it like code; the app reads it back into the tree on the canvas.
//
//   README.md                 the root (the product)
//   checkout/README.md        a system
//   checkout/cart/README.md   one of its parts
//   checkout/flow.png         an image Checkout's page shows
//   shared/payments/README.md a shared piece (everything under shared/ sits beside the tree)
//
// A node file:
//
//   ---
//   uses: [shared/payments]     other nodes it depends on (paths in the plan); optional: [...] for soft ones
//   files: [app/checkout]       where it lives in the repo
//   ordered: true               its parts run in order (order: [cart, payment] sets which)
//   ---
//   # Checkout
//   - Cart to payment                       ← a note
//   - One gift card per order
//   - ? Do guests need an account — Yes / No ← an open question, with answers after the dash
//
// Older files with a summary paragraph and ## Details / ## Open questions sections still read:
// the paragraph becomes the first bullet. Other user-defined sections stay in the file as page content.
import type { Area, Gap, Item, Note, Vocab } from './model.ts'

export type PlanFile = { path: string; text: string }
export const ROOT = '.'
export const SHARED = 'shared'

export const PLAN_FORMAT = [
  'The plan is a folder. One folder per node; the node itself is the README.md in it; child nodes are subfolders. The root README.md is the product. Shared pieces (things many systems use) are folders under shared/.',
  'A node file is a title and a list of short bullets, nothing else:',
  '```markdown',
  '---',
  'uses: [shared/payments, catalog]   # other nodes it depends on, as paths in the plan (optional: [...] for ones it works without)',
  'files: [app/checkout, lib/cart.ts] # where it lives in the repo',
  'order: [cart, payment]             # only if its children should appear in a set order',
  '---',
  '# Checkout',
  '',
  '- Cart to payment for guests and signed-in shoppers',
  '- Shipping address and method, then payment',
  '- One gift card per order',
  '- ? Do guests need an account to pay — Yes / No',
  '```',
  'Each bullet is one point, one line, plain words. Start a bullet with "? " for a question the plan leaves open (answers after a dash, split by /). No paragraphs, headings, tables, images or html. Put the most important bullet first.',
  'Folder names are short kebab-case. The root README.md may also set `stack: [...]` and `words:` (what this project calls root, group/groups, part/parts, section/sections, shared, sharedTitle; icon: house | server | package | boxes | gamepad).',
].join('\n')

// ─── Frontmatter ────────────────────────────────────────────────────────────

type Fm = Record<string, string | boolean | string[] | Record<string, string>>
const unquote = (s: string) => s.trim().replace(/^(['"])(.*)\1$/, '$2')
const inlineList = (v: string) =>
  v
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map(unquote)
    .filter(Boolean)

/** The small subset of YAML node files use: scalars, [inline, lists], - block lists, and one level of maps. */
export function parseFrontmatter(src: string): Fm {
  const out: Fm = {}
  const lines = src.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i])
    if (!m) continue
    const [, key, raw] = m
    const v = raw.replace(/\s+#.*$/, '').trim()
    if (v) {
      out[key] = v.startsWith('[') ? inlineList(v) : v === 'true' ? true : v === 'false' ? false : unquote(v)
      continue
    }
    const list: string[] = []
    const map: Record<string, string> = {}
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
      const l = lines[++i].trim()
      if (l.startsWith('- ')) list.push(unquote(l.slice(2)))
      else {
        const kv = /^([\w-]+):\s*(.*)$/.exec(l)
        if (kv) map[kv[1]] = unquote(kv[2].replace(/\s+#.*$/, ''))
      }
    }
    out[key] = list.length ? list : map
  }
  return out
}
const fmList = (v: Fm[string] | undefined) => (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : [])

/** Split a node file into its parsed frontmatter and markdown body. */
export function splitFrontmatter(text: string): { fm: Fm; body: string } {
  const norm = text.replace(/\r\n/g, '\n')
  const f = /^---\n([\s\S]*?)\n---\n?/.exec(norm)
  return f ? { fm: parseFrontmatter(f[1]), body: norm.slice(f[0].length) } : { fm: {}, body: norm }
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

/** Resolve a relative markdown link like [Payments](../shared/payments/) to a node in the tree. */
export function resolveNodeLink(href: string, fromDir: string, areas: { id: string; name: string }[]): { id: string; name: string } | undefined {
  const clean = href.trim().split(/[?#]/)[0]
  if (!clean || /^[a-z]+:/i.test(clean) || clean.startsWith('/')) return undefined
  const trimmed = clean.replace(/\/?README\.md$/i, '').replace(/\/+$/, '')
  const resolved = trimmed ? resolvePlanPath(fromDir, trimmed) : fromDir === ROOT ? '' : fromDir
  if (resolved === undefined) return undefined
  const id = resolved || ROOT
  return areas.find((a) => a.id === id)
}

// ─── One node ───────────────────────────────────────────────────────────────

export type ParsedNode = {
  dir: string
  fm: Fm
  name: string
  summary: string
  notes: Note[]
  open: Gap[]
  page: string
  items: Item[]
}
const fence = /^\s*(```|~~~)/
const KNOWN: Record<string, 'notes' | 'open'> = { details: 'notes', 'open questions': 'open', questions: 'open' }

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
const titleCase = (slug: string) => (slug ? slug.replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase()) : 'Project')
export const slug = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 40) || 'node'

export function parseNode(dir: string, text: string): ParsedNode {
  let body = text.replace(/\r\n/g, '\n')
  let fm: Fm = {}
  const f = /^---\n([\s\S]*?)\n---\n?/.exec(body)
  if (f) {
    fm = parseFrontmatter(f[1])
    body = body.slice(f[0].length)
  }
  const lines = body.split('\n')
  // Split into blocks by ## headings (outside code), keeping everything before the first as the head.
  const blocks: { title?: string; lines: string[] }[] = [{ lines: [] }]
  let inCode = false
  for (const l of lines) {
    if (fence.test(l)) inCode = !inCode
    if (!inCode && /^##\s+\S/.test(l) && !/^###/.test(l)) blocks.push({ title: l.replace(/^##\s+/, '').replace(/\s+#*\s*$/, '').trim(), lines: [] })
    else blocks[blocks.length - 1].lines.push(l)
  }
  // Head: "# Name", then the summary paragraph; anything after that is page.
  const head = blocks[0].lines
  let i = 0
  while (i < head.length && !head[i].trim()) i++
  let name = ''
  if (i < head.length && /^#\s+\S/.test(head[i])) name = head[i++].replace(/^#\s+/, '').replace(/\s+#*\s*$/, '').trim()
  while (i < head.length && !head[i].trim()) i++
  const para: string[] = []
  while (i < head.length && head[i].trim() && !/^(#|```|~~~|[-*+]\s|\||<|!\[)/.test(head[i].trim())) para.push(head[i++].trim())
  const out: ParsedNode = { dir, fm, name: name || titleCase(dir.split('/').pop() ?? ''), summary: para.join(' '), notes: [], open: [], page: '', items: [] }
  // An older file's summary paragraph shows as its first bullet.
  if (out.summary) out.items.push({ text: out.summary, kind: 'note' })
  const add = (text: string, fallback: Item['kind']) => {
    let kind = fallback
    let t = text
    const open = /^\?\s*/.exec(t)
    if (open && open[0]) (kind = 'open'), (t = t.slice(open[0].length))
    if (!t.trim()) return
    if (kind === 'open') {
      const m = /^(.*?\?)\s*(?:—|–|-{1,2}|:)\s*(.+)$/.exec(t)
      const gap: Gap = m ? { q: m[1].trim(), options: m[2].split(/\s*\/\s*|\s*\|\s*/).filter(Boolean) } : { q: t.trim() }
      out.open.push(gap)
      out.items.push({ text: gap.q, kind, options: gap.options })
    } else {
      out.notes.push({ text: t })
      out.items.push({ text: t, kind })
    }
  }
  // Bullets right under the title are the node's list; what else sits there is kept as page.
  const rest = head.slice(i)
  for (const t of bullets(rest)) add(t, 'note')
  const restPage = rest.filter((l) => !/^\s{0,3}[-*+]\s/.test(l) && !/^\s+\S/.test(l)).join('\n').trim()
  const page: string[] = restPage ? [restPage] : []
  for (const b of blocks.slice(1)) {
    const kind = KNOWN[b.title!.toLowerCase()]
    if (kind) for (const t of bullets(b.lines)) add(t, kind === 'notes' ? 'note' : 'open')
    else page.push(`## ${b.title}\n\n${b.lines.join('\n').trim()}`.trim())
  }
  out.page = page.join('\n\n').trim()
  if (!out.summary) out.summary = out.notes[0]?.text ?? out.name
  return out
}

// ─── The tree ───────────────────────────────────────────────────────────────

const dirOf = (path: string) => (path === 'README.md' ? ROOT : path.replace(/\/README\.md$/i, ''))
const parentDir = (dir: string) => (dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : ROOT)
/** Resolve "../x", "x/", a plan path, or a node's name to a node id, from the node at `from`. */
function resolver(byId: Map<string, ParsedNode>) {
  return (ref: string, from: string): string | undefined => {
    const r = ref.trim().replace(/\/?README\.md$/i, '').replace(/\/+$/, '')
    if (!r) return
    if (r.startsWith('.')) {
      const parts = (from === ROOT ? [] : from.split('/')).concat(r.split('/'))
      const out: string[] = []
      for (const s of parts) if (s === '..') out.pop()
      else if (s && s !== '.') out.push(s)
      const id = out.join('/') || ROOT
      if (byId.has(id)) return id
    }
    const plain = r.replace(/^\/+/, '')
    if (byId.has(plain)) return plain
    if (byId.has(SHARED + '/' + plain)) return SHARED + '/' + plain
    const low = r.toLowerCase()
    for (const [id, n] of byId) if (n.name.toLowerCase() === low || id.split('/').pop() === slug(r)) return id
  }
}

export type PlanTree = { areas: Area[]; vocab?: Partial<Vocab>; overview: string; stack: string[] }

/**
 * Read the folder into tree nodes. Node ids are their folder paths ("." for the root), so a node keeps
 * its place across reloads. When it was first seen is carried over from `prev`.
 */
export function treeFromFiles(files: PlanFile[], prev: Area[] = [], now = Date.now()): PlanTree {
  const nodes = files
    .filter((f) => /(^|\/)README\.md$/i.test(f.path) && !f.path.startsWith('.'))
    .map((f) => parseNode(dirOf(f.path), f.text))
  const byId = new Map(nodes.map((n) => [n.dir, n]))
  if (!byId.has(ROOT)) byId.set(ROOT, parseNode(ROOT, '# Project\n'))
  const resolve = resolver(byId)
  const old = new Map(prev.map((a) => [a.id, a]))
  const parentOf = (dir: string): string | undefined => {
    if (dir === ROOT || dir === SHARED) return undefined
    if (parentDir(dir) === SHARED) return undefined
    for (let d = parentDir(dir); ; d = parentDir(d)) {
      if (d === SHARED) return undefined
      if (byId.has(d)) return d
      if (d === ROOT) return ROOT
    }
  }
  const areas: Area[] = []
  for (const [dir, n] of byId) {
    if (dir === SHARED) continue
    const was = old.get(dir)
    const uses = [...fmList(n.fm.uses), ...fmList(n.fm.optional)].map((u) => resolve(u, dir)).filter((x): x is string => !!x && x !== dir)
    const soft = fmList(n.fm.optional).map((u) => resolve(u, dir)).filter((x): x is string => !!x)
    areas.push({
      id: dir,
      kind: dir === ROOT ? 'root' : 'step',
      parent: parentOf(dir),
      name: n.name,
      summary: n.summary,
      keywords: [],
      files: fmList(n.fm.files),
      ordered: n.fm.ordered === true ? true : undefined,
      uses: uses.length ? [...new Set(uses)] : undefined,
      soft: soft.length ? soft : undefined,
      notes: n.notes.length ? n.notes : undefined,
      open: n.open.length ? n.open : undefined,
      page: n.page || undefined,
      items: n.items.length ? n.items : undefined,
      updated: was?.updated ?? now,
      fallback: dir === ROOT ? true : undefined,
    })
  }
  // Order: root, then each node's children (by the parent's `order:`, else by name), shared pieces last.
  const kids = (id: string | undefined) => {
    const list = areas.filter((a) => a.parent === id && a.id !== ROOT && (id !== undefined || a.id.startsWith(SHARED + '/')))
    const order = id ? fmList(byId.get(id)?.fm.order).map((o) => resolve(o, id)) : []
    const rank = (a: Area) => {
      const i = order.indexOf(a.id)
      return i < 0 ? order.length : i
    }
    return list.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id))
  }
  const sorted: Area[] = []
  const walk = (a: Area) => {
    sorted.push(a)
    for (const k of kids(a.id)) walk(k)
  }
  walk(areas.find((a) => a.id === ROOT)!)
  for (const s of kids(undefined)) walk(s)
  // Anything unreachable (shouldn't happen) still shows, under the root.
  for (const a of areas) if (!sorted.includes(a)) sorted.push({ ...a, parent: ROOT })
  for (const a of sorted) if (a.parent === undefined && a.id !== ROOT) a.kind = 'foundation'
  const root = byId.get(ROOT)!
  const w = root.fm.words
  const words = w && typeof w === 'object' && !Array.isArray(w) ? (w as Record<string, string>) : undefined
  const sharedTitle = byId.get(SHARED)?.name
  const vocab: Partial<Vocab> | undefined = words || sharedTitle ? { ...(words as Partial<Vocab>), ...(sharedTitle ? { sharedTitle } : {}) } : undefined
  return { areas: sorted, vocab, overview: root.summary, stack: fmList(root.fm.stack) }
}

// ─── Writing a node ─────────────────────────────────────────────────────────

/** A node as its README.md. Used to start a plan and to move an older project onto files. */
export function nodeFile(a: Area, pathOf: (id: string) => string | undefined, extra: Fm = {}): string {
  const rel = (id: string) => pathOf(id)
  const fm: string[] = []
  const list = (k: string, v: string[]) => v.length && fm.push(`${k}: [${v.join(', ')}]`)
  const hard = (a.uses ?? []).filter((u) => !a.soft?.includes(u))
  list('uses', hard.map(rel).filter((x): x is string => !!x))
  list('optional', (a.soft ?? []).map(rel).filter((x): x is string => !!x))
  list('files', a.files)
  if (a.ordered) fm.push('ordered: true')
  for (const [k, v] of Object.entries(extra)) {
    if (Array.isArray(v)) list(k, v)
    else if (typeof v === 'object') {
      const entries = Object.entries(v).filter(([, x]) => x)
      if (entries.length) fm.push(`${k}:`, ...entries.map(([x, y]) => `  ${x}: ${y}`))
    } else fm.push(`${k}: ${v}`)
  }
  const out = [fm.length ? `---\n${fm.join('\n')}\n---\n` : '', `# ${a.name}`, '', a.summary, '']
  const section = (title: string, items: string[]) => items.length && out.push(`## ${title}`, '', ...items.map((x) => `- ${x}`), '')
  section('Details', (a.notes ?? []).map((n) => n.text))
  section('Open questions', (a.open ?? []).map((g) => (g.options?.length ? `${g.q} — ${g.options.join(' / ')}` : g.q)))
  if (a.page?.trim()) out.push(a.page.trim(), '')
  return out.join('\n').replace(/\n{3,}/g, '\n\n')
}

/** Write a whole tree out as a plan folder, with folder paths made from the names. */
export function filesFromAreas(areas: Area[], root: { vocab?: Vocab; stack?: string[]; overview?: string } = {}): { files: PlanFile[]; ids: Map<string, string> } {
  const ids = new Map<string, string>()
  const taken = new Set<string>()
  const place = (a: Area, base: string) => {
    let dir = (base === ROOT ? '' : base + '/') + slug(a.name)
    for (let n = 2; taken.has(dir); n++) dir = (base === ROOT ? '' : base + '/') + slug(a.name) + '-' + n
    taken.add(dir)
    ids.set(a.id, dir)
    for (const k of areas.filter((x) => x.parent === a.id)) place(k, dir)
  }
  const rootArea = areas.find((a) => a.kind === 'root')!
  ids.set(rootArea.id, ROOT)
  for (const k of areas.filter((x) => x.parent === rootArea.id)) place(k, ROOT)
  for (const s of areas.filter((x) => !x.parent && x.kind !== 'root')) place(s, SHARED)
  const pathOf = (id: string) => ids.get(id)
  const files: PlanFile[] = []
  for (const a of areas) {
    const dir = ids.get(a.id)
    if (!dir) continue
    const v = root.vocab
    const extra: Fm =
      dir === ROOT
        ? {
            ...(root.stack?.length ? { stack: root.stack } : {}),
            ...(v ? { words: { root: v.root, group: v.group, groups: v.groups, part: v.part, parts: v.parts, section: v.section ?? '', sections: v.sections ?? '', shared: v.shared, icon: v.icon } } : {}),
          }
        : {}
    const summary = dir === ROOT && root.overview ? root.overview : a.summary
    files.push({ path: dir === ROOT ? 'README.md' : dir + '/README.md', text: nodeFile({ ...a, summary }, pathOf, extra) })
  }
  if (areas.some((a) => !a.parent && a.kind !== 'root')) files.push({ path: SHARED + '/README.md', text: `# ${root.vocab?.sharedTitle ?? 'Shared'}\n\nPieces many systems use.\n` })
  return { files, ids }
}

// ─── What changed ───────────────────────────────────────────────────────────

const htmlIn = (s?: string) => (s?.match(/```html[\s\S]*?```|!\[[^\]]*\]\([^)]*\.html?\)|<(svg|div|figure|canvas|table)[\s>]/gi) ?? []).length
const sectionsOf = (page?: string) => {
  const out = new Map<string, string>()
  if (!page) return out
  let cur = ''
  let buf: string[] = []
  let inCode = false
  for (const l of page.split('\n')) {
    if (fence.test(l)) inCode = !inCode
    if (!inCode && /^##\s+\S/.test(l) && !/^###/.test(l)) {
      out.set(cur, buf.join('\n').trim())
      cur = l.replace(/^##\s+/, '').trim()
      buf = []
    } else buf.push(l)
  }
  out.set(cur, buf.join('\n').trim())
  out.delete('')
  return out
}

/** What a turn changed in the plan, in words, from the tree before and after it. */
export function planChanges(before: Area[], after: Area[], sharedTitle = 'Shared'): string[] {
  const out: string[] = []
  const was = new Map(before.map((a) => [a.id, a]))
  const now = new Map(after.map((a) => [a.id, a]))
  const name = (m: Map<string, Area>, id?: string) => (id ? m.get(id)?.name : undefined) ?? '?'
  const added = after.filter((a) => !was.has(a.id))
  const removed = before.filter((a) => !now.has(a.id))
  const movedFrom = new Map<string, Area>()
  for (const a of added) {
    const twin = removed.find((r) => r.name === a.name && !movedFrom.has(r.id) && ![...movedFrom.values()].includes(r))
    if (twin) movedFrom.set(a.id, twin)
  }
  for (const a of added) {
    const from = movedFrom.get(a.id)
    if (from) {
      out.push(`Moved ${a.name} under ${a.parent ? name(now, a.parent) : sharedTitle}`)
      continue
    }
    // Details that left a node for this new child: it was broken out.
    const src = a.parent ? was.get(a.parent) : undefined
    const taken = src ? (a.notes ?? []).filter((n) => src.notes?.some((m) => m.text === n.text)).length : 0
    if (src && taken) out.push(`Broke ${taken} detail${taken === 1 ? '' : 's'} of ${src.name} out into ${a.name}`)
    else out.push(a.parent ? `Added ${a.name} under ${name(now, a.parent)}` : `Added ${a.name} to ${sharedTitle}`)
  }
  for (const r of removed) if (![...movedFrom.values()].includes(r)) out.push(`Removed ${r.name}`)
  for (const a of after) {
    const b = was.get(a.id)
    if (!b) continue
    if (a.name !== b.name) out.push(`Renamed ${b.name} to ${a.name}`)
    else if (a.summary !== b.summary) out.push(`Updated ${a.name}`)
    const brokeOut = new Set(after.filter((k) => k.parent === a.id && !was.has(k.id)).flatMap((k) => (k.notes ?? []).map((n) => n.text)))
    for (const n of a.notes ?? []) if (!b.notes?.some((m) => m.text === n.text)) out.push(`Noted on ${a.name}: ${n.text}`)
    for (const n of b.notes ?? []) if (!a.notes?.some((m) => m.text === n.text) && !brokeOut.has(n.text)) out.push(`Took off ${a.name}: ${n.text}`)
    for (const g of a.open ?? []) if (!b.open?.some((m) => m.q === g.q)) out.push(`Open question on ${a.name}: ${g.q}`)
    for (const g of b.open ?? []) if (!a.open?.some((m) => m.q === g.q)) out.push(`Settled on ${a.name}: ${g.q}`)
    for (const u of a.uses ?? []) if (!b.uses?.includes(u)) out.push(`${a.name} now uses ${name(now, u)}`)
    const sb = sectionsOf(b.page)
    for (const [title, body] of sectionsOf(a.page)) {
      if (sb.get(title) === body) continue
      if (htmlIn(body) > htmlIn(sb.get(title))) out.push(`Added a visualization to ${a.name}: ${title}`)
      else out.push(`${sb.has(title) ? 'Rewrote' : 'Wrote'} “${title}” on ${a.name}`)
    }
    for (const title of sb.keys()) if (!sectionsOf(a.page).has(title)) out.push(`Removed “${title}” from ${a.name}`)
  }
  return out.slice(0, 30)
}

// ─── Where the folder lives ─────────────────────────────────────────────────

/** Read, write and snapshot a project's plan folder (electron/plan.cjs in the app; in memory for tests). */
export interface PlanStore {
  init(project: string, files?: PlanFile[]): Promise<{ dir: string }>
  read(project: string): Promise<PlanFile[]>
  write(project: string, path: string, data: { text?: string; bytes?: Uint8Array }): Promise<unknown>
  snapshot(project: string, message: string): Promise<string>
  readAt(project: string, commit: string): Promise<PlanFile[]>
  restore(project: string, commit: string): Promise<void>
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
