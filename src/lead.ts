import type { Area, FeedItem, Project } from './model.ts'
import { PLAN_FORMAT, ROOT, planChanges, treeFromFiles } from './planfs.ts'
import type { PlanFile } from './planfs.ts'
import { treesOf, treeOfTurn } from './trees.ts'
import { systemsOf } from './systems.ts'
import { authoredRelationships } from './relationships.ts'

export type Turn = {
  kind?: 'answer' | 'work'
  /** The node the message is about. */
  node?: string
  reply: string
  conflict?: { question: string; options: string[]; answered?: string }
  /** What changed in the plan, in words (worked out from the folder before and after). */
  review?: import('./review.ts').Review
  changes: string[]
  /** The reply had no @ lines; kept as a plain answer. */
  unread?: boolean
}

/** The project with its nodes read from the plan folder. */
export function loadPlan(project: Project, files: PlanFile[], now = Date.now()): Project {
  const out = { ...structuredClone(project), areas: treeFromFiles(files, project.areas, now).areas }
  out.canvasOrder = treesOf(out).map(t => t.id)
  return out
}

// ─── What the lead sees ─────────────────────────────────────────────────────

export const LEAD_ROLE = [
  'You are the planner for a project with user-defined trees. Build them from what the user tells you in the app.',
  'Work only inside the plan folder. Never read a source repository, run builds, commit, or start other agents.',
].join('\n')

export function turnPrompt(p: Project, f: FeedItem, dir: string, first: boolean) {
  const trees = treesOf(p)
  const node = f.here
  const systems = systemsOf(p.areas)
  const prior = p.feed.find((x) => x.id === f.answering)
  const previous = p.feed.find(x => x.id === f.revises)
  const decisions: string[] = []
  const visited = new Set<string>()
  let ancestor = previous
  while (ancestor?.turn?.review && !visited.has(ancestor.id)) {
    visited.add(ancestor.id)
    decisions.unshift(...ancestor.turn.review.conflicts.filter(c => c.answer).map(c => JSON.stringify({ rule: c.node, conflict: c.question, resolution: c.answer })))
    ancestor = p.feed.find(x => x.id === ancestor?.revises)
  }
  const history = p.feed.slice(0, p.feed.findIndex((item) => item.id === f.id))
    .filter((item) => item.turn).slice(-6)
  return [
    ...(first ? [LEAD_ROLE, PLAN_FORMAT] : []),
    'New message from the user:',
    `“${f.message}”`,
    `The plan is the folder ${dir}`,
    node ? `Selected node: ${node}` : 'Selected node: none',
    ...(f.create ? [`Create a child of ${f.create.under ?? node} using the user's description.`] : []),
    ...(previous?.turn?.review ? [
      'Revise the original proposal against this fresh copy. Carry forward the entire request and all choices. Stage the resulting edits, including effects on related nodes.',
      ...decisions,
    ] : []),
    ...(history.length ? ['Recent conversation:', ...history.flatMap(item => {
      const review = item.turn?.review
      return [
        `User: ${item.message}\nPlanner: ${item.text}`,
        ...(item.turn?.conflict ? ['Question: ' + item.turn.conflict.question] : []),
        ...(review ? [
          'Proposal status: ' + (review.status === 'ready' ? 'awaiting user review' : review.status),
          ...review.edits.map(e => e.kind + ' [' + e.node + '] ' + e.detail),
          ...review.conflicts.map(c => c.question + ' — ' + (c.answer ?? 'Unresolved')),
        ] : []),
      ]
    })] : []),
    'Project trees and decisions:',
    ...trees.map((t) => `- ${t.name} (${t.id})`),
    ...p.areas.flatMap((a) => [`[${a.id}] ${a.name}: ${a.summary}`, ...(a.items ?? []).map((item) => `  - ${item.kind === 'open' ? '? ' : ''}${item.text}`)]),
    ...p.areas.flatMap((a) => authoredRelationships(a, p.areas).map(edge => `[${a.id}] ${edge.reason} [${edge.target}]`)),
    ...Array.from(systems.owned, ([id, defs]) => `[${id}] owns sections: ${defs.map(d => d.id + (d.shared ? ' (branch default)' : ' (local or explicitly linked)')).join(', ')}`),
    ...p.areas.flatMap(a => [
      ...(a.variations ?? []).map(v => `[${a.id}] ${v.mode} [${v.system}] ${v.text}`),
      ...(systems.uses.get(a.id) ?? []).map(use => `[${a.id}] ${use.excluded ? 'excluded from' : use.changes.some(c => c.rule.mode === 'overrides') ? 'uses a replacement for' : use.definition.section ? 'participates in' : 'inherits'} [${use.definition.id}] from [${use.owner.id}]${use.changes.length ? ' with scoped decisions at ' + use.changes.map(c => c.source.id).join(', ') : ''}`),
    ]),
    'When proposing a change, read the owning node and follow relevant named relationships in either direction, including across branches. Trace through intermediate decisions where the effect continues. Explain which local rules would be affected and why, preserving their thresholds and exceptions unless the user changes them.',
    'Read relevant plan node files across all trees, including their full text. Use only established decisions as constraints. Open questions are undecided.',
    'The user sees every tree on one canvas. The selected node is where they are looking, and a message may concern other trees. Put each decision in the tree whose subject it belongs to. One request may edit several trees. A tree root README.md uses the tree title. Place each new child inside its parent folder. Put shared rules on their owner and use-specific decisions on the relevant child. Answer questions without inventing decisions.',
    prior?.turn?.conflict
      ? `The user is resolving this conflict: “${prior.turn.conflict.question}”. The existing rule is in ${prior.turn.node ?? treeOfTurn(prior)}. Their original proposal was “${prior.message}”. Apply the chosen resolution. Keeping the rule leaves it intact. Record a scoped exception where it applies and link it to the rule it qualifies if the owner is another node. A rule change updates the owning node even if it is in a sibling tree. Mention other decisions that may need review.`
      : 'Identify every contradiction with established decisions. Name the exact existing rule and the requested change. Offer concrete alternatives for each, including a scoped exception when appropriate and changing the owning rule when warranted. Check effective defaults and exclusions.',
    'First break the request into concrete decisions. Then explore the relevant README files, parent sections, participants and linked branches. The folder is an isolated draft. Stage the proposed additions and edits there, including a tentative version of contested changes. Never access a different folder. For a question alone, answer without editing.',
    'Choose the output by intent. When the user only wants information, explanation, or advice, answer in plain language without editing the draft. End with a separate @answer line and no proposal annotations. A request such as “could you add this?” is a change, even if phrased as a question. If the user asks for both an explanation and a change, return a proposal.',
    'For a change, introduce the proposal in one sentence. Put the details in the change and conflict rows. End your reply with the following separate lines, without Markdown fences. Use @step <short work item> for each part of the request. Use @change {"node":"exact folder ID","detail":"specific proposed change"} for each edited node. The app reads the staged files for the actual changes. For EVERY unresolved decision use @conflict {"node":"existing rule folder ID","question":"requested behavior and conflicting rule","options":["specific choice","another choice"]}. Unresolved decisions belong here and never on a card. Include @review blocked if any conflict remains or @review ready after checking the tree, including when the requested change is already present. End with @node <main folder ID>.',
  ].join('\n')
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
    if (key === 'node') out.node = value.trim().replace(/^\.\/(?=.)/, '').replace(/\/?README\.md$/i, '').replace(/\/+$/, '') || ROOT
    else if (key === 'ask') out.ask = { question: value.trim(), options }
    else if (key === 'option' && value.trim()) options.push(value.trim())
  }
  if (out.ask && !out.ask.question) delete out.ask
  if (out.ask && !out.ask.options.length) out.ask.options.push('Keep the plan as it is', 'Make an exception for this case', 'Change the rule')
  return out
}

/**
 * Apply the lead's reply to the message in feed item `feedId`. `project` already has the folder as the
 * turn left it; `before` is the tree when the message went out, for the list of what changed.
 */
export function applyReply(project: Project, feedId: string, text: string, before: Area[]): Project {
  const p = structuredClone(project)
  const f = p.feed.find((x) => x.id === feedId)
  if (!f) return project
  delete f.pending
  const r = parseReply(text)
  const known = (id?: string) => (id && p.areas.some((a) => a.id === id) ? id : undefined)
  const node = known(r.node) ?? known(f.here) ?? f.here ?? treeOfTurn(f)
  const turn: Turn = { node, reply: r.reply, changes: [] }
  if (r.unread) turn.unread = true
  if (r.ask) turn.conflict = r.ask
  else turn.changes = planChanges(before, p.areas)
  f.turn = turn
  f.text = turn.reply || (turn.conflict ? turn.conflict.question : turn.changes.length ? 'Updated the plan.' : 'Done.')
  f.area = turn.node
  return p
}
