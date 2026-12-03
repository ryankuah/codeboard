import test from 'node:test'
import assert from 'node:assert/strict'
import { ask, conflictsOf, newProject } from './model.ts'
import { loadPlan, parseReply, turnPrompt } from './lead.ts'
import { PLAN_FORMAT } from './planfs.ts'

const blank = () => newProject('Game')
const node = (id: string, text: string) => ({ path: id + '/README.md', text })
const rules = [
  node('story-lore', '# Story lore\n\n## Powers\nWhat living things can do.\n- [[Magic]]'),
  node('powers', '# Powers\n\nAbilities characters have.'),
  node('magic', '# Magic\n\n## Spells\n- [[Healing]] — the first spell you learn'),
  node('healing', '# Healing\n\n- Healing only works on the living.'),
  node('quests', '# Quests'),
]

test('the planner sees every node, every link with its category node, and the new plan format', () => {
  const p = loadPlan(blank(), rules)
  const sent = ask(p, 'Revive the king', { here: 'quests' })
  const message = turnPrompt(sent.p, sent.p.feed.at(-1)!, '/plans/game', true)
  assert.match(message, /Selected node: quests/)
  assert.match(message, /Healing only works on the living/)
  assert.ok(message.includes('[story-lore] —Powers (category node [powers])→ [magic]'))
  assert.ok(message.includes('[magic] —Spells (no category node yet)→ [healing] — the first spell you learn'))
  assert.ok(message.includes('[story-lore] ## Powers: What living things can do.'))
  assert.ok(message.includes(PLAN_FORMAT))
  assert.match(PLAN_FORMAT, /Never use a verb/)
  assert.match(message, /Never read a source repository/)
  const anywhere = ask(p, 'Revive the king')
  assert.match(turnPrompt(anywhere.p, anywhere.p.feed.at(-1)!, '/plans/game', true), /Selected node: none/)
})

test('a revised proposal carries every resolved conflict forward', () => {
  const p = loadPlan(blank(), rules)
  const sent = ask(p, 'Revive the king', { here: 'quests' })
  const review = { base: 'b', steps: [], edits: [], status: 'ready' as const,
    conflicts: [{ node: 'healing', question: 'Healing only works on the living. Make an exception?', options: ['Only for the king', 'Keep the rule'], answer: 'Only for the king' }] }
  const proposed = { ...sent.p, feed: sent.p.feed.map(f => f.id === sent.id ? { ...f, pending: undefined, turn: { kind: 'work' as const, node: 'quests', reply: 'An earlier rule applies.', review } } : f) }
  assert.equal(conflictsOf(proposed).length, 0, 'an answered conflict no longer waits')
  const revised = ask(proposed, 'Revive the king', { here: 'quests', revises: sent.id })
  const prompt = turnPrompt(revised.p, revised.p.feed.at(-1)!, '/plans/game', true)
  assert.match(prompt, /Revise the original proposal/)
  assert.ok(prompt.includes(JSON.stringify({ rule: 'healing', conflict: review.conflicts[0].question, resolution: 'Only for the king' })))
})

test('a new node request names the node to link it from; the reply drops its @node line', () => {
  const p = loadPlan(blank(), rules)
  const sent = ask(p, 'Restoration', { here: 'healing', create: { under: 'healing' } })
  assert.ok(turnPrompt(sent.p, sent.p.feed.at(-1)!, '/plans/game', true).includes('link it from [healing] under the category it belongs to'))
  assert.deepEqual(parseReply('Here is an idea.'), { reply: 'Here is an idea.' })
  assert.deepEqual(parseReply('Linked it.\n@node story-lore/README.md'), { reply: 'Linked it.', node: 'story-lore' })
})
