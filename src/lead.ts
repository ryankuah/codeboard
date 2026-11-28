// The lead decides what each message means. Nothing here guesses from keywords, and nothing comes
// back as json.
//
// The plan is a folder (planfs.ts): one README.md per node. Every message goes to the lead thread with
// where the folder is and a short outline of it. The lead reads what it needs (the plan and the code),
// edits the files like code, and answers; the canvas redraws from the folder as it goes. It ends its
// reply with a few @ lines:
//   @node checkout            the node the message is mostly about
//   @ask Replace Stripe?      when the message contradicts the plan: ask instead (its edits are undone)
//   @option Keep Stripe       one line per answer
import { pathTo, rootOf } from './model.ts'
import type { Area, FeedItem, NodeKind, Project, Vocab } from './model.ts'
import { PLAN_FORMAT, ROOT, planChanges, treeFromFiles } from './planfs.ts'
import type { PlanFile } from './planfs.ts'

export type Turn = {
  /** The node the message is about. */
  node?: string
  reply: string
  conflict?: { question: string; options: string[]; answered?: string }
  /** What changed in the plan, in words (worked out from the folder before and after). */
  changes: string[]
  /** The reply had no @ lines; kept as a plain answer. */
  unread?: boolean
}

// ─── Words for the tree ─────────────────────────────────────────────────────

export const defaultVocab: Vocab = {
  root: 'project',
  section: 'area',
  sections: 'areas',
  group: 'system',
  groups: 'systems',
  part: 'part',
  parts: 'parts',
  shared: 'shared piece',
  sharedTitle: 'Shared',
  ordered: false,
  link: 'uses',
  icon: 'boxes',
}
const ICONS: Vocab['icon'][] = ['house', 'server', 'package', 'boxes', 'gamepad']

/**
 * The structural kind of every node follows from where it sits: a top-level node whose children have
 * children of their own is a section, other top-level nodes are groups, and everything below a group is a
 * part. Shared pieces sit beside the root.
 */
export function normalizeKinds(areas: Area[]) {
  const kids = new Map<string, Area[]>()
  for (const a of areas) if (a.parent) kids.set(a.parent, [...(kids.get(a.parent) ?? []), a])
  const root = areas.find((a) => a.kind === 'root')
  for (const a of areas) {
    if (a.kind === 'root') continue
    if (!a.parent) {
      a.kind = 'foundation'
      continue
    }
    const parent = areas.find((x) => x.id === a.parent)
    let kind: NodeKind = 'step'
    if (parent?.id === root?.id) kind = (kids.get(a.id) ?? []).some((k) => (kids.get(k.id) ?? []).length > 0) ? 'section' : 'flow'
    else if (parent?.kind === 'section') kind = 'flow'
    a.kind = kind
  }
  for (const a of areas) {
    if (a.kind === 'root' || !a.parent) continue
    const parent = areas.find((x) => x.id === a.parent)
    if (parent?.kind === 'section') a.kind = 'flow'
    else if (parent && parent.kind !== 'root') a.kind = 'step'
  }
  return areas
}

// ─── Reading the folder into the project ────────────────────────────────────

/** The nearest node that still exists for an id, walking up its path, else the root. */
export function nearest(areas: Area[], id?: string): string {
  if (!id) return ROOT
  for (let d = id; ; d = d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : ROOT) {
    if (areas.some((a) => a.id === d)) return d
    if (d === ROOT) return ROOT
  }
}

/** The project with its tree read from the plan folder. */
export function loadPlan(project: Project, files: PlanFile[], now = Date.now()): Project {
  const p = structuredClone(project)
  const t = treeFromFiles(files, p.areas, now)
  p.areas = normalizeKinds(t.areas)
  if (t.vocab) {
    const words = Object.fromEntries(Object.entries(t.vocab).filter(([k, v]) => typeof v === 'string' && v && k !== 'icon'))
    p.vocab = { ...p.vocab, ...words, icon: ICONS.find((i) => i === t.vocab!.icon) ?? p.vocab.icon, ordered: false, link: 'uses' }
  }
  p.brief = { ...p.brief, overview: t.overview || p.brief.overview, stack: t.stack.length ? t.stack : p.brief.stack }
  return p
}

// ─── What the lead sees ─────────────────────────────────────────────────────

export const LEAD_ROLE = [
  'You are the lead for this project inside Codeboard, a visual idea and project planner. The user talks only to you. You keep the project plan, a folder of markdown files that describes the ideas and systems, and answer questions about it.',
  'You may read the repository, and you edit the plan folder and nothing else: you never edit the repository, commit, run builds or start servers, and you never start other agents or threads.',
].join('\n')

const short = (s: string, n = 140) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
export const dirLabel = (id: string) => (id === ROOT ? './' : id + '/')

/** One line per node, indented, so the lead knows what's where before it opens anything. */
export function outline(p: Project) {
  const out: string[] = []
  const line = (a: Area, depth: number) => {
    const bits = [`${'  '.repeat(depth)}${dirLabel(a.id)} — ${a.name}: ${short(oneLine(a.summary), 100)}`]
    if (a.notes?.length) bits.push(`${a.notes.length} details`)
    if (a.open?.length) bits.push(`${a.open.length} open`)
    out.push(bits.join(' · '))
    for (const c of p.areas.filter((x) => x.parent === a.id)) line(c, depth + 1)
  }
  const root = rootOf(p)
  if (root) line(root, 0)
  for (const s of p.areas.filter((a) => a.kind === 'foundation')) line(s, 1)
  return out
}

/** The message for the lead thread. */
export function turnPrompt(p: Project, f: FeedItem, dir: string, first: boolean) {
  const here = f.here ? p.areas.find((a) => a.id === f.here) : undefined
  const answering = f.answering ? p.feed.find((x) => x.id === f.answering) : undefined
  const where = here && `${dirLabel(here.id)} (${pathTo(p, here.id).map((a) => a.name).join(' › ')})`
  const context = [
    f.create
      ? `They asked for a new node${where ? ` under ${where}` : ''}. Make a new node folder for it${where ? ' there' : ' where it fits best'}, with a title and the bullets the message gives (a short node is fine here), and end with @node set to the new folder.`
      : where && (f.direct ? `They sent it from the chat on ${where}, so it is about that node unless it clearly says otherwise.` : `They were looking at ${where} when they sent it.`),
    answering?.turn?.conflict && `It answers the question you asked them: “${answering.turn.conflict.question}” (about their earlier message “${answering.message}”).`,
  ].filter(Boolean)
  const lines = [
    ...(first ? [LEAD_ROLE, ''] : []),
    'New message from the user:',
    `“${f.message}”`,
    ...context,
    '',
    `The plan is the folder ${dir}`,
    'What is in it now (open any README.md for the whole node):',
    ...outline(p),
    '',
    'Work through it in order:',
    '1. Read the parts of the plan (and the code) the message touches. If it contradicts something the plan already says, do not change the plan: ask instead (see @ask below). If it is a question, answer it in your reply, reading the code if needed; change the plan only if the answer shows the plan is wrong or missing something.',
    '2. Otherwise edit the plan folder so it says what the message adds or changes. Each node is a title and a list of short bullets (see the format). Something new goes in as a bullet on the node it belongs to, not as a new folder: a node with one bullet in it is noise. Make a new node folder only when the user asks for one, or when a node has grown to about 8 or more bullets and 3 or more of them clearly form one part: then move those bullets into the new child’s README.md. A question the plan leaves open is a "? " bullet. If a README still has an old summary paragraph or ## sections, rewrite it as bullets when you edit it. Rename, move or delete folders when the structure changes; delete a node only when the user clearly asked to drop it. Keep the plan to what the systems are or are being built to be: no tasks or wishes.',
    '',
    'Reply to the user in one to three sentences, then end with this line and nothing after it:',
    '@node <the folder the message is mostly about, e.g. checkout, or . for the whole project>',
    'When the message contradicts the plan, end with these instead (any edits you made to the plan are undone):',
    '@node <folder>',
    '@ask <the question, e.g. Checkout pays through Stripe. Replace it with PayPal?>',
    '@option <one answer per line, e.g. Keep Stripe>',
    '@option <Switch to PayPal>',
    ...(first ? ['', PLAN_FORMAT] : []),
  ]
  return lines.join('\n')
}

// ─── The reply ──────────────────────────────────────────────────────────────

export type Reply = { reply: string; node?: string; ask?: { question: string; options: string[] }; unread?: boolean }

// @work, @title and @brief are no longer asked for; a lead that still writes them is read past.
const KEY = /^@(node|work|ask|title|brief|option)\b/
/** The lead's reply: what it said, and the @ lines at the end. */
export function parseReply(text: string): Reply {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  // The trailer starts at the first @ line after which only @ lines follow (until @brief, which takes the rest).
  let start = -1
  for (let i = 0; i < lines.length && start < 0; i++) {
    if (!KEY.test(lines[i].trim())) continue
    let ok = true
    for (let j = i; j < lines.length; j++) {
      const l = lines[j].trim()
      if (/^@brief\b/.test(l)) break
      if (l && !KEY.test(l)) {
        ok = false
        break
      }
    }
    if (ok) start = i
  }
  if (start < 0) return { reply: text.trim(), unread: true }
  const out: Reply = { reply: lines.slice(0, start).join('\n').trim() }
  const options: string[] = []
  let brief = false
  for (const raw of lines.slice(start)) {
    const m = /^@(\w+)\s*(.*)$/.exec(raw.trim())
    if (brief && !(m && KEY.test(raw.trim()) && m[1] !== 'brief')) continue
    if (!m) continue
    const [, key, value] = m
    brief = key === 'brief'
    if (key === 'node') out.node = value.trim().replace(/^\.\/(?=.)/, '').replace(/\/+$/, '') || ROOT
    else if (key === 'ask') out.ask = { question: value.trim(), options }
    else if (key === 'option' && value.trim()) options.push(value.trim())
  }
  if (out.ask && !out.ask.question) delete out.ask
  if (out.ask && !out.ask.options.length) out.ask.options.push('Keep the plan as it is', 'Change it as I asked')
  return out
}

/**
 * Apply the lead's reply to the message in feed item `feedId`. `project` already has the folder as the
 * turn left it; `before` is the tree when the message went out, for the list of what changed.
 */
export function applyReply(project: Project, feedId: string, text: string, before: Area[], now = Date.now()): Project {
  const p = structuredClone(project)
  const f = p.feed.find((x) => x.id === feedId)
  if (!f) return project
  delete f.pending
  const r = parseReply(text)
  const node = r.node && p.areas.some((a) => a.id === r.node) ? r.node : nearest(p.areas, r.node ?? f.here)
  const turn: Turn = { node, reply: r.reply, changes: [] }
  if (r.unread) turn.unread = true
  if (r.ask) turn.conflict = r.ask
  else turn.changes = planChanges(before, p.areas, p.vocab.sharedTitle)
  if (turn.changes.length) p.brief.updated = now
  f.turn = turn
  if (!turn.conflict) f.review = 'ready'
  f.text = turn.reply || (turn.conflict ? turn.conflict.question : turn.changes.length ? 'Updated the plan.' : 'Done.')
  f.area = turn.node
  return p
}
