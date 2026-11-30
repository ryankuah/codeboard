import test from 'node:test'
import assert from 'node:assert/strict'
import { ask, conflictsOf, newProject } from './model.ts'
import { applyReply, loadPlan, parseReply, turnPrompt } from './lead.ts'
import { addTree, branchesOf, treeOfTurn, treesOf } from './trees.ts'
import { systemsOf } from './systems.ts'
import { ruleView } from './links.ts'
import { planChanges } from './planfs.ts'

const blank = () => newProject('Game')
const lore = 'trees/story-lore'
const healing = lore + '/magic/healing'
const quests = 'trees/quests'

test('scoped sections belong to one card and apply only to named participants across branches', () => {
  const root = 'trees/world'
  const section = root + '/social/visits'
  const residents = root + '/residents'
  const friend = residents + '/friend'
  const files = [
    [root, '# World'], [root + '/social', '# Social'], [residents, '# Residents'],
    [friend, '# Friend'], [friend + '/child', '# Child'], [residents + '/landlord', '# Landlord'],
    [section, '---\nsection: true\n---\n# Visits\n\n## Relationships\n### applies to\n- [[' + friend + ']]'],
  ].map(([id, text]) => ({ path: id + '/README.md', text }))
  const project = loadPlan(blank(), files)
  const systems = systemsOf(project.areas)
  assert.equal(systems.owned.get(root + '/social')?.[0].id, section)
  assert.equal(systems.uses.get(friend)?.[0].definition.id, section)
  assert.deepEqual(systems.uses.get(friend + '/child'), [])
  assert.deepEqual(systems.uses.get(residents + '/landlord'), [])
  const sent = ask(project, 'Who can visit?', { tree: root, here: friend })
  assert.ok(turnPrompt(sent.p, sent.p.feed.at(-1)!, '/plans/world', true).includes(`[${section}] applies to [${friend}]`))
})
const rules = [
  { path: lore + '/README.md', text: '# Story lore' },
  { path: lore + '/magic/README.md', text: '# Magic' },
  { path: healing + '/README.md', text: '# Healing\n\n- Healing only works on the living.' },
  { path: quests + '/README.md', text: '# Quests' },
]

test('a new project is empty; trees are user-named and have independent folders', () => {
  assert.deepEqual(treesOf(blank()), [])
  const p = addTree(addTree(addTree(blank(), 'Story lore'), 'Quests'), 'Story lore')
  assert.deepEqual(treesOf(p).map((t) => t.id), [lore, quests, lore + '-2'])
  assert.equal(p.activeTree, lore + '-2')
})

test('folder ancestry builds a tree and isolates siblings; legacy plans retain their root', () => {
  const p = loadPlan(blank(), [...rules, { path: 'README.md', text: '# Earlier plan' },
    { path: 'systems/checkout/README.md', text: '# Checkout' }])
  assert.deepEqual(treesOf(p).map((t) => t.name), ['Story lore', 'Earlier plan', 'Quests'])
  const added = loadPlan(p, [...rules, { path: 'README.md', text: '# Earlier plan' }, { path: 'trees/art/README.md', text: '# Art' }])
  assert.deepEqual(treesOf(added).map((t) => t.name), ['Story lore', 'Earlier plan', 'Quests', 'Art'], 'a new tree joins at the end')
  const branches = branchesOf(p.areas, lore)
  assert.deepEqual([...branches.keys()], [lore, lore + '/magic'])
  assert.equal(branches.get(lore + '/magic')?.[0].id, healing)
  assert.equal(branchesOf(p.areas, '.').get('.')?.[0].id, 'systems/checkout')
})

test('a proposal sees decisions across the project and keeps its originating tree through resolution', () => {
  const p = loadPlan(blank(), rules)
  const sent = ask(p, 'Revive the king', { tree: quests, here: quests })
  const message = turnPrompt(sent.p, sent.p.feed.at(-1)!, '/plans/game', true)
  assert.match(message, /Selected node: trees\/quests/)
  const anywhere = ask(p, 'Revive the king')
  assert.match(turnPrompt(anywhere.p, anywhere.p.feed.at(-1)!, '/plans/game', true), /Selected node: none/)
  assert.match(message, /Healing only works on the living/)
  assert.match(message, /Never read a source repository/)
  const response = `An earlier rule applies.\n@node ${healing}\n@ask Healing only works on the living. Make an exception?\n@option Only for the king\n@option Keep the rule`
  const blocked = applyReply(sent.p, sent.id, response, p.areas)
  const conflict = conflictsOf(blocked)[0]
  assert.equal(treeOfTurn(conflict), quests)
  assert.equal(conflict.turn?.node, healing)
  assert.deepEqual(conflict.turn?.changes, [])
  const answered = ask(blocked, 'Only for the king', { here: quests, tree: quests, answering: sent.id })
  const resolution = turnPrompt(answered.p, answered.p.feed.at(-1)!, '/plans/game', true)
  assert.match(resolution, /Only for the king/)
  assert.match(resolution, /Their original proposal was “Revive the king”/)
  assert.equal(conflictsOf(answered.p).length, 0)
})

test('new child requests carry the selected parent; unstructured replies remain readable', () => {
  const p = loadPlan(blank(), rules)
  const sent = ask(p, 'Restoration', { here: healing, tree: lore, create: { under: healing } })
  assert.ok(turnPrompt(sent.p, sent.p.feed.at(-1)!, '/plans/game', true).includes('Create a child of ' + healing))
  assert.deepEqual(parseReply('Here is an idea.'), { reply: 'Here is an idea.', unread: true })
  assert.equal(parseReply('@node trees/story-lore/README.md').node, lore)
})

test('shared defaults flow to new descendants, retain local provenance and stop at scope boundaries', () => {
  const tree = 'trees/people'
  const loan = tree + '/borrowing'
  const file = (id: string, text: string) => ({ path: tree + id + '/README.md', text })
  const files = [
    file('', '# People'), file('/borrowing', '---\nshared: true\n---\n# Borrowing\n\nAsk for a loan.'),
    file('/borrowing/repayment', '# Repayment'), file('/friends', '# Friends'),
    file('/family', '# Family\n\n## Adds to [[' + loan + ']]\n\nFamily discount.'),
    file('/family/parents', '# Parents'), file('/family/parents/guardian', '# Guardian\n\n## Overrides [[' + loan + ']]\n\nAdvances only.'),
    file('/pets', '# Pets\n\n## Excludes [[' + loan + ']]\n\nPets cannot lend.'), file('/pets/cat', '# Cat'),
    file('/loose', '---\nloose: true\n---\n# Loose'), file('/loose/note', '# Note'),
    file('/pets/talking', '# Talking pet\n\n## Overrides [[' + loan + ']]\n\nLends shells.'),
    { path: 'trees/other/README.md', text: '# Other' },
  ]
  const p = loadPlan(blank(), files)
  const { owned, uses } = systemsOf(p.areas)
  const use = (id: string) => uses.get(tree + id)![0]
  assert.equal(owned.get(tree)![0].id, loan)
  assert.deepEqual(use('/friends').changes, [])
  assert.equal(use('/family/parents').changes[0].source.id, tree + '/family')
  assert.deepEqual(use('/family/parents/guardian').changes.map(c => c.rule.text), ['Advances only.'])
  for (const id of ['/loose', '/loose/note']) assert.equal(use(id).definition.id, loan)
  assert.ok(use('/pets/cat').excluded)
  assert.equal(use('/pets/talking').excluded, false)
  const borrowingView = ruleView(p.areas, uses, [loan])
  assert.ok(!borrowingView.visible.has('trees/other'), 'a tree the rule never reaches is hidden')
  assert.ok(borrowingView.visible.has(tree + '/pets/talking'))
  assert.ok(borrowingView.visible.has(tree + '/pets'))
  assert.ok(!borrowingView.visible.has(tree + '/pets/cat'))
  for (const id of ['/borrowing', '/borrowing/repayment']) assert.equal(use(id), undefined)
  assert.deepEqual(uses.get('trees/other'), [])
  assert.equal(p.areas.find(a => a.id === tree + '/friends')?.variations, undefined)
  const after = loadPlan(p, [...files, file('/neighbor', '# Neighbor')])
  assert.equal(systemsOf(after.areas).uses.get(tree + '/neighbor')![0].definition.id, loan)
  const modified = loadPlan(p, files.map(f => ({ ...f, text: f.text.replace('Pets cannot lend.', 'Applies only to people.') })))
  assert.ok(planChanges(p.areas, modified.areas).some(line => line.includes('Applies only to people.')))
  const sent = ask(p, 'Can a cat lend money?', { tree, here: tree + '/pets/cat' })
  const prompt = turnPrompt(sent.p, sent.p.feed.at(-1)!, '/plans/life', true)
  assert.ok(prompt.includes('[' + tree + '/pets/cat] excluded from [' + loan + ']'))
  assert.ok(prompt.includes('Pets cannot lend.'))
})
