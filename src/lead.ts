import type { FeedItem, Project } from './model.ts'
import { PLAN_FORMAT, ROOT, assetsOf, readNodes } from './planfs.ts'
import type { PlanFile } from './planfs.ts'
import { factsOf } from './graph.ts'

export type Turn = {
  kind?: 'answer' | 'work'
  /** The node the message is about. */
  node?: string
  reply: string
  review?: import('./review.ts').Review
}

/** The project with its nodes read from the plan folder. */
export function loadPlan(project: Project, files: PlanFile[], now = Date.now()): Project {
  return { ...structuredClone(project), areas: readNodes(files, project.areas, now), assets: assetsOf(files) }
}

// ─── What the lead sees ─────────────────────────────────────────────────────

export const LEAD_ROLE = [
  'You are the planner for a project made of nodes and the relationships between them. Build it from what the user tells you in the app.',
  'Work only inside the plan folder. Never read a source repository, run builds, commit, or start other agents.',
].join('\n')

export function turnPrompt(p: Project, f: FeedItem, dir: string, first: boolean) {
  const node = f.here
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
    ...(f.create ? [`Create a new node from the user's description and link it from [${f.create.under ?? node}] under the category it belongs to.`] : []),
    ...(previous?.turn?.review ? [
      'Revise the original proposal against this fresh copy. Carry forward the entire request and all choices. Stage the resulting edits, including effects on related nodes.',
      ...decisions,
    ] : []),
    ...(history.length ? ['Recent conversation:', ...history.flatMap(item => {
      const review = item.turn?.review
      return [
        `User: ${item.message}\nPlanner: ${item.text}`,
        ...(review ? [
          'Proposal status: ' + (review.status === 'ready' ? 'awaiting user review' : review.status),
          ...review.edits.map(e => e.kind + ' [' + e.node + '] ' + e.detail),
          ...review.conflicts.map(c => c.question + ' — ' + (c.answer ?? 'Unresolved')),
        ] : []),
      ]
    })] : []),
    'Project nodes and decisions:',
    ...p.areas.flatMap((a) => [`[${a.id}] ${a.name}: ${a.summary}`, ...(a.items ?? []).map((item) => `  - ${item.kind === 'open' ? '? ' : ''}${item.text}`)]),
    'Relationships, written as [from] —category→ [to]:',
    ...factsOf(p.areas),
    'When proposing a change, read the node it belongs to and follow its relationships in both directions: the nodes it links to, the nodes that link to it, and its category nodes. Explain which existing decisions would be affected and why, preserving their details unless the user changes them.',
    'Read relevant plan node files, including their full text. Use only established decisions as constraints. Open questions are undecided.',
    'The selected node is where the user is looking, and a message may concern other nodes. One request may edit several nodes. Put each decision on the node it belongs to and link the nodes that use it. Answer questions without inventing decisions.',
    'Identify every contradiction with established decisions. Name the exact existing decision and the requested change. Offer concrete alternatives for each, including an exception on one node when appropriate and changing the original decision when warranted.',
    'First break the request into concrete decisions. Then explore the relevant README files and the nodes linked to and from them. The folder is an isolated draft. Stage the proposed additions and edits there, including a tentative version of contested changes. Never access a different folder. For a question alone, answer without editing.',
    'Choose the output by intent. When the user only wants information, explanation, or advice, answer in plain language without editing the draft. End with a separate @answer line and no proposal annotations. A request such as “could you add this?” is a change, even if phrased as a question. If the user asks for both an explanation and a change, return a proposal.',
    'For a change, introduce the proposal in one sentence. Put the details in the change and conflict rows. End your reply with the following separate lines, without Markdown fences. Use @step <short work item> for each part of the request. Use @change {"node":"exact folder ID","detail":"specific proposed change"} for each edited node. The app reads the staged files for the actual changes. For EVERY unresolved decision use @conflict {"node":"existing rule folder ID","question":"requested behavior and conflicting rule","options":["specific choice","another choice"]}. Unresolved decisions belong here and never on a card. Include @review blocked if any conflict remains or @review ready after checking the plan, including when the requested change is already present. End with @node <main folder ID>.',
  ].join('\n')
}

// ─── The reply ──────────────────────────────────────────────────────────────

/** What the planner said, without its @node line, and the node that line names. */
export function parseReply(text: string): { reply: string; node?: string } {
  let node: string | undefined
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter(line => {
    const m = /^\s*@node\s+(.+?)\s*$/.exec(line)
    if (m) node = m[1].replace(/^\.\/(?=.)/, '').replace(/\/?README\.md$/i, '').replace(/\/+$/, '') || ROOT
    return !m
  })
  return { reply: lines.join('\n').trim(), ...(node ? { node } : {}) }
}
