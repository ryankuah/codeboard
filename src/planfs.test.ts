import test from 'node:test'
import assert from 'node:assert/strict'
import { assetName, assetsOf, buildStates, embedInFile, resolveAsset, withoutStrayFiles, parseNode, plainText, planChanges, resolveNodeLink, resolvePlanPath, tagRefs, readNodes } from './planfs.ts'
import { categoryKey, childPath, dependenciesOf, orderOf, revealKeys, rootsOf, sectionKey, sectionsOf } from './graph.ts'
import { buildReview, readAnnotations } from './review.ts'
import type { Review } from './review.ts'
import { overlay } from './suggest.ts'
import type { FeedItem } from './model.ts'
import type { PlanFile } from './planfs.ts'

const T = Date.UTC(2026, 10, 27, 9)

const TODDLER = [
  '# Toddler stage',
  '',
  'The first phase of life.',
  '',
  '## Notes',
  '- Parents make most choices [[Life]]',
  '- ? Can a toddler get hurt — Yes / No',
  '',
  '## Story arcs',
  'What happens to the player as a toddler.',
  '- [[Birth]] — choose your name',
  '- [Favourite colour](../favourite-colour/)',
  '- First steps',
  '- [[Missing]]',
  '',
  '## Inventory',
  '- [[Blankie]]: added to your items',
  '',
].join('\n')

const node = (dir: string, text: string): PlanFile => ({ path: dir + '/README.md', text })
const LIFE: PlanFile[] = [
  node('life', '# Life\n\nA life simulation game.\n\n## Phases of life\nPhases a player goes through.\n- [[Toddler stage]]\n- [[Childhood]]\n\n## Game systems\n- [[Board]]'),
  node('toddler-stage', TODDLER),
  node('childhood', '# Childhood\n\n## Story arcs\n- [[First day of school]]'),
  node('phases-of-life', '# Phases of life\n\nThe stages of a life.'),
  node('game-systems', '# Game systems'),
  node('story-arcs', '# Story arcs'),
  node('inventory', '# Inventory'),
  node('board', '# Board\n\n## Inventory\nItems.\n- [[Blankie]]'),
  node('birth', '# Birth'), node('favourite-colour', '# Favourite colour'), node('first-steps', '# First steps'),
  node('blankie', '# Blankie'), node('first-day-of-school', '# First day of school'),
]

test('a node file is a title, a description, notes, and one relationship per ## section', () => {
  const n = parseNode('toddler-stage', TODDLER)
  assert.equal(n.name, 'Toddler stage')
  assert.equal(n.summary, 'The first phase of life.')
  assert.deepEqual(n.items.map((i) => [i.kind, i.text, i.options ?? []]), [
    ['note', 'Parents make most choices [[Life]]', []],
    ['open', 'Can a toddler get hurt', ['Yes', 'No']],
  ])
  assert.deepEqual(n.relations, [
    { name: 'Story arcs', line: 'What happens to the player as a toddler.', refs: [
      { ref: 'Birth', note: 'choose your name' }, { ref: 'path:../favourite-colour/' }, { ref: 'First steps' }, { ref: 'Missing' },
    ] },
    { name: 'Inventory', line: '', refs: [{ ref: 'Blankie', note: 'added to your items' }] },
  ])
  assert.equal(plainText('Parents make most choices [[Life|life]]'), 'Parents make most choices life')
  assert.deepEqual(tagRefs('a [[B]] c [[D|e]]'), ['B', 'D'])
})

test('bullets under the description are notes, and Open questions are kept apart from relationships', () => {
  const n = parseNode('checkout', '# Checkout\n\nCart to payment.\n\n- Guests pay\n\n## Open questions\n- Accounts? — Yes / No\n')
  assert.deepEqual(n.items.map((i) => [i.kind, i.text]), [['note', 'Guests pay'], ['open', 'Accounts?']])
  assert.deepEqual(n.relations, [])
})

test('relationships resolve to nodes by title, path or folder name, and name their category node', () => {
  const areas = readNodes(LIFE, [], T)
  const toddler = areas.find((a) => a.id === 'toddler-stage')!
  assert.deepEqual(toddler.relations, [
    { name: 'Story arcs', type: 'story-arcs', line: 'What happens to the player as a toddler.', links: [
      { node: 'birth', note: 'choose your name' }, { node: 'favourite-colour' }, { node: 'first-steps' },
    ] },
    { name: 'Inventory', type: 'inventory', links: [{ node: 'blankie', note: 'added to your items' }] },
  ])
  assert.deepEqual(rootsOf(areas).map(a => a.id), ['life'], 'category nodes and linked nodes are not roots')
})

test('a card shows its relationships, and a category node also shows every node that uses it, in canvas order', () => {
  const areas = readNodes(LIFE, [], T)
  const order = orderOf(areas)
  const arcs = sectionsOf(areas, 'story-arcs', order)
  assert.deepEqual(arcs.own, [])
  assert.deepEqual(arcs.flipped.map(s => [s.name, s.source, s.links.map(l => l.node)]), [
    ['Toddler stage', 'toddler-stage', ['birth', 'favourite-colour', 'first-steps']],
    ['Childhood', 'childhood', ['first-day-of-school']],
  ])
  const inventory = sectionsOf(areas, 'inventory', order)
  assert.deepEqual(inventory.flipped.map(s => s.name), ['Toddler stage', 'Board'], 'Toddler stage is met before Board walking from Life')
  assert.deepEqual(sectionsOf(areas, 'life', order).own.map(s => [s.name, s.type, s.line]), [
    ['Phases of life', 'phases-of-life', 'Phases a player goes through.'], ['Game systems', 'game-systems', undefined],
  ])
})

test('revealing a node opens the sections on the shortest path to it', () => {
  const areas = readNodes(LIFE, [], T)
  const toddler = childPath('life', 'r:Phases of life', 'toddler-stage')
  assert.deepEqual(revealKeys(areas, 'birth'), [sectionKey('life', 'r:Phases of life'), sectionKey(toddler, 'r:Story arcs')])
  assert.deepEqual(revealKeys(areas, 'story-arcs'), [sectionKey('life', 'r:Phases of life'), sectionKey(toddler, 'r:Story arcs'), categoryKey(toddler, 'r:Story arcs')])
  assert.deepEqual(revealKeys(areas, 'life'), [])
})

test('a change depends on the nodes it links to, the nodes linking to it and its categories', () => {
  const areas = readNodes(LIFE, [], T)
  assert.deepEqual([...dependenciesOf(areas, ['blankie'])].sort(), ['blankie', 'board', 'inventory', 'toddler-stage'])
  assert.deepEqual([...dependenciesOf(areas, ['childhood'])].sort(), ['childhood', 'first-day-of-school', 'life', 'phases-of-life', 'story-arcs'])
})

test('planChanges lists nodes, notes, questions and links in words', () => {
  const before = readNodes([node('life', '# Life\n\n- Age advances\n- ? Elders — Yes / No\n')], [], T)
  const after = readNodes([
    node('life', '# Life\n\nWhole life.\n\n- Age advances\n- Phases fire events\n\n## Game systems\n- [[Board]] — where you choose things to do\n'),
    node('board', '# Board'),
  ], before, T)
  assert.deepEqual(planChanges(before, after), [
    'Added Board',
    'Updated Life',
    'Noted on Life: Phases fire events',
    'Settled on Life: Elders',
    'Linked Board under Life › Game systems',
  ])
  const linked = (life: string) => readNodes([node('life', '# Life\n\n' + life), node('board', '# Board')], [], T)
  assert.deepEqual(planChanges(linked('## Game systems\n- [[Board]]'), linked('## Systems\n- [[Board]]')), ['Linked Board under Life › Systems', 'Unlinked Board from Life › Game systems'])
  assert.deepEqual(planChanges(linked('## Game systems\n- [[Board]]'), linked('## Game systems\n- [[Board]] — the main screen')), ['Updated the link from Life to Board'])
})

test('relative plan paths and node links resolve safely within the plan folder', () => {
  const areas = [{ id: '.', name: 'Life sim' }, { id: 'life', name: 'Life' }, { id: 'event-bus', name: 'Event bus' }]
  assert.equal(resolvePlanPath('life', 'flow.html'), 'life/flow.html')
  assert.equal(resolvePlanPath('life', '../event-bus/diagram.png'), 'event-bus/diagram.png')
  assert.equal(resolvePlanPath('life', '../../etc/passwd'), undefined)
  assert.equal(resolvePlanPath('life', 'repo:src/app.ts'), undefined)
  assert.equal(resolveNodeLink('../event-bus/', 'life', areas)?.id, 'event-bus')
  assert.equal(resolveNodeLink('..', 'life', areas)?.id, '.')
  assert.equal(resolveNodeLink('https://example.com', 'life', areas), undefined)
})

test('embeds are kept wherever they are written and added under the description', () => {
  const n = parseNode('x', '# X\n\nAbout.\n\n![Map](map.png)\n\n## Notes\n- One\n\n![Flow](flow.html)\n\n## Relationships\n- [[y]]\n')
  assert.equal(n.summary, 'About.')
  assert.deepEqual(n.items.map(i => i.text), ['One'])
  assert.match(n.page, /!\[Map\]\(map\.png\)[\s\S]*!\[Flow\]\(flow\.html\)/)
  const text = embedInFile('# X\n\nAbout.\n\n```\n## not a heading\n```\n\n## Notes\n- One\n', [{ title: 'A [b]', file: 'a.png' }])
  assert.equal(text, '# X\n\nAbout.\n\n```\n## not a heading\n```\n\n![A  b](a.png)\n\n## Notes\n- One\n')
  assert.equal(embedInFile('# X\n', [{ title: 'a', file: 'a.png' }]), '# X\n\n![a](a.png)\n')
  assert.equal(assetName('Screen Shot.PNG', f => f === 'screen-shot.png'), 'screen-shot-2.png')
  const assets = { 'trees/a/my pic.png': '1' }
  assert.equal(resolveAsset('../my%20pic.png', 'trees/a/b', assets), 'trees/a/my pic.png')
  assert.equal(resolveAsset('../../../../x.png', 'trees/a', assets), undefined)
  assert.equal(resolveAsset('https://x.test/a.png', 'trees/a', assets), undefined)
})

test('a proposal lists embedded files, ignores stray ones, and previews them', () => {
  const before: PlanFile[] = [
    { path: 'trees/a/README.md', text: '# A\n\n![Old](old.png)' }, { path: 'trees/a/old.png', text: 'o1' },
    { path: 'trees/a/b/README.md', text: '# B' },
  ]
  const draft: PlanFile[] = [
    { path: 'trees/a/README.md', text: '# A' },
    { path: 'trees/a/b/README.md', text: '# B\n\n![Flow](img/flow.html)' }, { path: 'trees/a/b/img/flow.html', text: 'f1' },
    { path: 'scratch.png', text: 's1' }, { path: 'trees/a/b/unused.html', text: 'u1' },
  ]
  assert.deepEqual(Object.keys(assetsOf(withoutStrayFiles(before, draft))), ['trees/a/b/img/flow.html'])
  const review = buildReview('base', before, draft, readAnnotations('@review ready'))
  assert.deepEqual(review.edits.map(e => [e.kind, e.path, e.node]).sort(), [
    ['Add', 'trees/a/b/img/flow.html', 'trees/a/b'], ['Change', 'trees/a/README.md', 'trees/a'],
    ['Change', 'trees/a/b/README.md', 'trees/a/b'], ['Remove', 'trees/a/old.png', 'trees/a'],
  ])
  const feed = (r: Review): FeedItem[] => [{ id: 'f', role: 'lead', text: '', at: 0, turn: { reply: '', review: r } }]
  const view = overlay(readNodes(before), assetsOf(before), feed(review))
  assert.deepEqual([...view.nodes].map(([id, s]) => [id, s.kind]).sort(), [['trees/a', 'change'], ['trees/a/b', 'change']])
  assert.deepEqual(view.assets, { 'trees/a/old.png': 'o1', 'trees/a/b/img/flow.html': 'f1' })
  // Replacing only the file leaves its node on the canvas.
  const swap = buildReview('base', before, before.map(f => f.text === 'o1' ? { ...f, text: 'o2' } : f), readAnnotations('@review ready'))
  const saved = readNodes(before)
  assert.deepEqual(swap.edits.map(e => [e.kind, e.name, e.detail]), [['Change', 'old.png', 'Image on A']])
  assert.deepEqual(overlay(saved, assetsOf(before), feed(swap)).areas.map(a => a.id), saved.map(a => a.id))
})

test('a linked plan says which nodes are implemented, changed since, or not implemented', () => {
  assert.equal(buildStates(undefined).size, 0)
  assert.equal(buildStates({ built: {}, current: { a: '1' } }).size, 0, 'an unlinked plan has no states')
  const states = buildStates({ folder: '/repo', built: { a: '1', b: '2', gone: '3' }, current: { a: '1', b: '9', c: '4' } })
  assert.deepEqual([...states], [['a', 'implemented'], ['b', 'changed'], ['c', 'new']])
})
