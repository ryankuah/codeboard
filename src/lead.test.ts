import test from 'node:test'
import assert from 'node:assert/strict'
import { accept, ask, conflictsOf, newProject, readyOf } from './model.ts'
import type { Project } from './model.ts'
import { applyReply, defaultVocab, loadPlan, parseReply, turnPrompt } from './lead.ts'
import type { PlanFile } from './planfs.ts'

const T = Date.UTC(2026, 10, 27, 9)
const DIR = '/plans/life'

const INITIAL_FILES: PlanFile[] = [
  {
    path: 'README.md',
    text: [
      '---',
      'files: [app/index.tsx]',
      'stack: [Expo]',
      'words:',
      '  root: game',
      '  group: system',
      '  groups: systems',
      '  part: feature',
      '  parts: features',
      '  icon: gamepad',
      '---',
      '# Life',
      '',
      'A text life sim.',
      '',
    ].join('\n'),
  },
  { path: 'life-stages/README.md', text: '# Life stages\n\nWhat happens when.\n' },
  { path: 'life-stages/infancy/README.md', text: '---\nuses: [event-engine]\n---\n# Infancy\n\nFirst year.\n' },
  { path: 'life-stages/infancy/first-words/README.md', text: '# First words\n\nType a word.\n' },
  {
    path: 'event-engine/README.md',
    text: [
      '---',
      'uses: [shared/save-data, ghost]',
      'optional: [minigames]',
      '---',
      '# Event engine',
      '',
      'Runs story beats.',
      '',
      '## Details',
      '- Picks the next beat by age',
      '- Beats can branch on choices',
      '- Arcs span several years',
      '',
    ].join('\n'),
  },
  { path: 'event-engine/arcs/README.md', text: '# Arcs\n\nMulti-step stories.\n' },
  {
    path: 'minigames/README.md',
    text: '# Minigames\n\nOptional games.\n\n## Open questions\n- Keep minigames in the text version? — Yes / No\n',
  },
  { path: 'shared/save-data/README.md', text: '# Save data\n\nLocal storage.\n' },
]

/** A mapped project loaded from markdown files, connected with a running lead thread. */
function mapped(): { p: Project; files: Map<string, string> } {
  const files = new Map(INITIAL_FILES.map((f) => [f.path, f.text]))
  let p = newProject('Life', 0, defaultVocab, T)
  p.live = { root: '/repo/life', title: 'Life', planDir: DIR, linkedAt: T, map: 'done', lead: { id: 'lead', runs: 1, seen: 1 } }
  p = loadPlan(p, [...files].map(([path, text]) => ({ path, text })), T)
  return { p, files }
}

const byName = (p: Project, name: string) => p.areas.find((a) => a.name === name)!

/** Send a message, let the scripted lead edit `files`, reload the plan, and apply its reply. */
function turn(
  state: { p: Project; files: Map<string, string> },
  text: string,
  lead: (ctx: { files: Map<string, string> }) => string,
  at: Parameters<typeof ask>[2] = {},
) {
  const sent = ask(state.p, text, at, T + 1000)
  const f = sent.p.feed.find((x) => x.id === sent.id)!
  const message = turnPrompt(sent.p, f, DIR, false)
  const withIds = { ...sent.p, feed: sent.p.feed.map((x) => (x.id === f.id ? { ...x, leadRun: 2 } : x)) }
  const before = structuredClone(withIds.areas)
  const snapshot = new Map(state.files)
  const reply = lead({ files: state.files })
  // Conflict replies undo any edits made to the folder, just like the runner does.
  if (parseReply(reply).ask) {
    state.files.clear()
    for (const [k, v] of snapshot) state.files.set(k, v)
  }
  const reloaded = loadPlan(withIds, [...state.files].map(([path, text]) => ({ path, text })), T + 2000)
  const out = applyReply(reloaded, f.id, reply, before, T + 2000)
  return { state: { p: out, files: state.files }, p: out, f: out.feed.find((x) => x.id === f.id)!, message }
}

test('the folder becomes the tree: levels follow depth, links by path, open questions on their node', () => {
  const { p } = mapped()
  const kind = (n: string) => byName(p, n).kind
  assert.equal(kind('Life'), 'root')
  assert.equal(kind('Life stages'), 'section', 'a top-level node whose children have children is an area')
  assert.equal(kind('Infancy'), 'flow')
  assert.equal(kind('First words'), 'step')
  assert.equal(kind('Event engine'), 'flow')
  assert.equal(kind('Save data'), 'foundation')
  assert.deepEqual(byName(p, 'Event engine').uses, ['shared/save-data', 'minigames'], 'unknown paths are dropped')
  assert.deepEqual(byName(p, 'Event engine').soft, ['minigames'])
  assert.equal(byName(p, 'Minigames').open?.[0].q, 'Keep minigames in the text version?')
  assert.equal(p.vocab.group, 'system')
  assert.deepEqual(byName(p, 'Event engine').notes?.map((d) => d.text), ['Picks the next beat by age', 'Beats can branch on choices', 'Arcs span several years'])
})

test('the lead sees the folder path and outline in its prompt, and nothing about workers', () => {
  let { p } = mapped()
  const sent = ask(p, 'Add a pet system', { here: 'life-stages/infancy' }, T)
  p = sent.p
  const message = turnPrompt(p, p.feed.find((f) => f.id === sent.id)!, DIR, false)
  assert.doesNotMatch(message, /@work|worker|thread/i)
  assert.match(message, /“Add a pet system”/)
  assert.match(message, /The plan is the folder \/plans\/life/)
  assert.match(message, /life-stages\/infancy\/ — Infancy: First year\./)
  assert.match(message, /They were looking at life-stages\/infancy\/ \(Life › Life stages › Infancy\)/)
})

test('additions in the plan folder land at once as changes on the message', () => {
  const { p, f } = turn(mapped(), 'Add pets that age with you', ({ files }) => {
    files.set(
      'life-stages/pets/README.md',
      '---\nuses: [event-engine]\n---\n# Pets\n\n- A pet that ages with you.\n- A pet ages one year per life year\n',
    )
    files.set('life-stages/pets/adoption/README.md', '# Adoption\n\nPick a pet.\n')
    // A lead that still writes the old work lines is read past.
    return ['Pets are new; added them under Life stages.', '@node life-stages/pets', '@work new', '@title Add pets', '@brief', 'Build the pet system.'].join('\n')
  })
  const pets = byName(p, 'Pets')
  assert.equal(pets.parent, 'life-stages')
  assert.equal(pets.kind, 'flow')
  assert.equal(byName(p, 'Adoption').parent, 'life-stages/pets')
  assert.deepEqual(pets.uses, ['event-engine'])
  assert.ok(f.turn!.changes.includes('Added Pets under Life stages'))
  assert.ok(f.turn!.changes.includes('Added Adoption under Pets'))
  assert.equal(f.text, 'Pets are new; added them under Life stages.')
  assert.equal(f.area, 'life-stages/pets')
  assert.ok(pets.notes!.some((n) => n.text === 'A pet ages one year per life year'))
  assert.equal(f.pending, undefined)
  assert.equal('tasks' in p, false)
})

test('new details land in the node file; breaking them out moves them to a child folder', () => {
  const first = turn(mapped(), 'Events can be delayed by a year', ({ files }) => {
    files.set(
      'event-engine/README.md',
      files.get('event-engine/README.md')! + '- A beat can be pushed back a year\n- Delayed beats come back first\n',
    )
    return 'Added to the event engine.\n@node event-engine'
  })
  assert.equal(first.p.areas.length, mapped().p.areas.length, 'no new nodes')
  assert.deepEqual(first.f.turn!.changes, [
    'Noted on Event engine: A beat can be pushed back a year',
    'Noted on Event engine: Delayed beats come back first',
  ])

  const second = turn(first.state, 'Break Event engine into smaller nodes', ({ files }) => {
    files.set(
      'event-engine/README.md',
      files
        .get('event-engine/README.md')!
        .replace('- A beat can be pushed back a year\n', '')
        .replace('- Delayed beats come back first\n', ''),
    )
    files.set(
      'event-engine/delays/README.md',
      '# Delays\n\nBeats that wait.\n\n## Details\n- A beat can be pushed back a year\n- Delayed beats come back first\n',
    )
    return 'Delays are their own part now.\n@node event-engine'
  })
  const delays = byName(second.p, 'Delays')
  assert.equal(delays.parent, 'event-engine')
  assert.deepEqual(delays.notes!.map((d) => d.text), ['A beat can be pushed back a year', 'Delayed beats come back first'])
  assert.ok(second.f.turn!.changes.includes('Broke 2 details of Event engine out into Delays'))
})

test('page sections and visualizations in a node README show up in changes', () => {
  const { p, f } = turn(mapped(), 'Draw how the event engine picks beats', ({ files }) => {
    files.set(
      'event-engine/README.md',
      files.get('event-engine/README.md')! +
        '\n## How it works\n\nEach year the engine filters beats by age.\n\n## Beat selection\n\n```html\n<svg><text>age → filter → weight</text></svg>\n```\n',
    )
    return 'Drew it on the event engine’s page.\n@node event-engine'
  })
  assert.ok(f.turn!.changes.includes('Wrote “How it works” on Event engine'))
  assert.ok(f.turn!.changes.includes('Added a visualization to Event engine: Beat selection'))
  assert.match(byName(p, 'Event engine').page!, /## Beat selection\n\n```html\n<svg>/)
})

test('a conflict undoes edits and waits for your answer; answering closes it', () => {
  const start = mapped()
  const before = structuredClone(start.p.areas)
  const { p, f } = turn(start, 'Drop the event engine and script every stage by hand', ({ files }) => {
    files.delete('event-engine/README.md')
    return [
      'Every stage runs on the event engine today.',
      '@node event-engine',
      '@ask Stages are built on the event engine. Replace it with hand-written scripts?',
      '@option Keep the engine',
      '@option Script by hand',
    ].join('\n')
  })
  assert.deepEqual(p.areas, before, 'edits were undone on conflict')
  assert.equal(conflictsOf(p).length, 1)
  const answered = ask(p, 'Keep the engine', { answering: f.id }, T + 3000)
  assert.equal(conflictsOf(answered.p).length, 0)
  const next = answered.p.feed.find((x) => x.id === answered.id)!
  assert.match(turnPrompt(answered.p, next, DIR, false), /It answers the question you asked them: “Stages are built on the event engine/)
})

test('answers, moves, renames, and plain replies without @ lines', () => {
  let r = turn(mapped(), 'Where do arcs live?', () => 'In src/engine/arcs.ts.\n@node event-engine/arcs')
  assert.equal(r.f.text, 'In src/engine/arcs.ts.')
  assert.equal(r.f.area, 'event-engine/arcs')
  assert.deepEqual(r.f.turn!.changes, [])

  r = turn(r.state, 'Move arcs and rename saves', ({ files }) => {
    files.set('life-stages/arcs/README.md', files.get('event-engine/arcs/README.md')!)
    files.delete('event-engine/arcs/README.md')
    files.set('shared/save-data/README.md', '# Saves\n\nLocal storage.\n')
    return 'Updated the folders.\n@node .'
  })
  assert.equal(byName(r.p, 'Arcs').parent, 'life-stages')
  assert.equal(byName(r.p, 'Arcs').kind, 'flow')
  assert.ok(byName(r.p, 'Saves'))

  const plain = turn(r.state, 'Hello?', () => 'I read your message but I am not sure what to change.')
  assert.equal(plain.f.turn!.unread, true)
  assert.equal(plain.f.text, 'I read your message but I am not sure what to change.')
})

test('a finished reply waits for review; saying more about that node or accepting it clears it; conflicts never do', () => {
  const first = turn(mapped(), 'Events can be delayed by a year', ({ files }) => {
    files.set('event-engine/README.md', files.get('event-engine/README.md')! + '- A beat can be pushed back a year\n')
    return 'Added to the event engine.\n@node event-engine'
  })
  assert.deepEqual(readyOf(first.p).map((f) => f.id), [first.f.id])
  // Saying more from the node's chat takes the place of the reply waiting for review.
  const more = ask(first.p, 'And delayed beats come back first', { here: 'event-engine', direct: true }, T + 3000)
  assert.equal(readyOf(more.p).length, 0)
  assert.match(turnPrompt(more.p, more.p.feed.find((f) => f.id === more.id)!, DIR, false), /sent it from the chat on event-engine\/ \(Life › Event engine\), so it is about that node/)
  // Accepting clears it too.
  assert.equal(readyOf(accept(first.p, [first.f.id])).length, 0)
  const conflict = turn(mapped(), 'Drop the event engine', () => 'No.\n@node event-engine\n@ask Drop it?\n@option Keep\n@option Drop')
  assert.equal(readyOf(conflict.p).length, 0, 'a question for you is not ready for review')
})

test('a new-node request tells the lead to make the folder where you asked', () => {
  const { p } = mapped()
  const sent = ask(p, 'Pets: a pet ages with you', { here: 'life-stages', create: { under: 'life-stages' } }, T)
  const message = turnPrompt(sent.p, sent.p.feed.find((f) => f.id === sent.id)!, DIR, false)
  assert.match(message, /They asked for a new node under life-stages\/ \(Life › Life stages\)\. Make a new node folder for it there/)
  const free = ask(p, 'Weather', { create: {} }, T)
  assert.match(turnPrompt(free.p, free.p.feed.find((f) => f.id === free.id)!, DIR, false), /They asked for a new node\. Make a new node folder for it where it fits best/)
})
