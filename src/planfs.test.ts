import test from 'node:test'
import assert from 'node:assert/strict'
import { connectInFile, parseNode, plainText, planChanges, resolveNodeLink, resolvePlanPath, tagRefs, treeFromFiles } from './planfs.ts'
import { authoredRelationships } from './relationships.ts'
import type { PlanFile } from './planfs.ts'

const T = Date.UTC(2026, 10, 27, 9)

const LIFE = [
  '# Life',
  '',
  "Tracks the player's whole life.",
  '',
  '## Notes',
  '- Age advances once per in-game year',
  '- Each phase fires its own events [[Phases of life]] [[Event bus|the bus]]',
  '- ? Does death end the run — Yes / No',
  '',
  '## Connections',
  '- Careers — where the money comes from',
  '',
  '### Event categories',
  '- [[Phases of life]]',
  '',
  '### Architecture',
  '- [Event bus](../event-bus/README.md)',
  '',
  '## Timeline',
  '',
  'Free-form page text stays on the page.',
  '',
].join('\n')

test('a node file is a title, a description, notes with [[tags]], and connections grouped by purpose', () => {
  const n = parseNode('life', LIFE)
  assert.equal(n.name, 'Life')
  assert.equal(n.summary, "Tracks the player's whole life.")
  assert.deepEqual(
    n.items.map((i) => [i.kind, i.text, i.refs ?? [], i.options ?? []]),
    [
      ['note', 'Age advances once per in-game year', [], []],
      ['note', 'Each phase fires its own events [[Phases of life]] [[Event bus|the bus]]', ['Phases of life', 'Event bus'], []],
      ['open', 'Does death end the run', [], ['Yes', 'No']],
    ],
  )
  assert.deepEqual(n.groups, [
    { name: '', refs: ['Careers'] },
    { name: 'Event categories', refs: ['Phases of life'] },
    { name: 'Architecture', refs: ['path:../event-bus/README.md'] },
  ])
  assert.equal(n.page, '## Timeline\n\nFree-form page text stays on the page.')
  assert.equal(plainText(n.items[1].text), 'Each phase fires its own events Phases of life the bus')
  assert.deepEqual(tagRefs('a [[B]] c [[D|e]]'), ['B', 'D'])
})

test('older files: bullets under the title, Details and Open questions sections, and frontmatter still read', () => {
  const n = parseNode('checkout', '---\nuses: [payments]\n---\n# Checkout\n\nCart to payment.\n\n- Guests pay\n\n## Details\n- One gift card\n\n## Open questions\n- Accounts? — Yes / No\n')
  assert.deepEqual(n.items.map((i) => i.text), ['Guests pay', 'One gift card', 'Accounts?'])
  assert.equal(n.items[2].kind, 'open')
})

test('the folder becomes flat nodes: [[tags]], paths and folder names resolve; self and project tags drop', () => {
  const files: PlanFile[] = [
    { path: 'README.md', text: '# Life sim\n\nA game.\n\n- About [[Life]] and [[Life sim]]\n\n## Connections\n- [[Life]]\n' },
    { path: 'life/README.md', text: LIFE },
    { path: 'phases-of-life/README.md', text: '# Phases of life\n\n- Mentions [[phases-of-life]] itself and [[life]]\n' },
    { path: 'event-bus/README.md', text: '# Event bus\n' },
    { path: 'careers/README.md', text: '# Careers\n' },
    { path: '.hidden/README.md', text: '# Hidden\n' },
  ]
  const { areas, overview } = treeFromFiles(files, [], T)
  assert.equal(overview, 'A game.')
  assert.deepEqual(areas.map((a) => [a.id, a.kind]), [['.', 'root'], ['careers', 'node'], ['event-bus', 'node'], ['life', 'node'], ['phases-of-life', 'node']])
  const life = areas.find((a) => a.id === 'life')!
  assert.deepEqual(life.groups, [
    { name: '', nodes: ['careers'] },
    { name: 'Event categories', nodes: ['phases-of-life'] },
    { name: 'Architecture', nodes: ['event-bus'] },
  ])
  assert.deepEqual(life.items![1].tags, ['phases-of-life', 'event-bus'])
  assert.equal(life.items![1].refs, undefined)
  assert.deepEqual(areas[0].items![0].tags, ['life'])
  assert.deepEqual(areas.find((a) => a.id === 'phases-of-life')!.items![0].tags, ['life'])
})

test('connecting a node edits the file in place', () => {
  const linked = connectInFile(LIFE, 'Toddler')
  assert.match(linked, /- Careers — where the money comes from\n- \[\[Toddler\]\]\n\n### Event categories/, 'a plain link goes above the groups')
  assert.equal(connectInFile(linked, 'toddler'), linked)
  const grouped = connectInFile(LIFE, 'Social', 'event categories')
  assert.match(grouped, /### Event categories\n- \[\[Phases of life\]\]\n- \[\[Social\]\]\n\n### Architecture/, 'into the group it names, whatever the case')
  assert.equal(connectInFile(grouped, 'Social', 'Event categories'), grouped)
  assert.match(connectInFile(LIFE, 'Social', 'Contributing systems'), /- \[Event bus\]\(\.\.\/event-bus\/README\.md\)\n\n### Contributing systems\n- \[\[Social\]\]\n\n## Timeline/, 'a new group at the end of the section')
  assert.notEqual(connectInFile(LIFE, 'Careers', 'Event categories'), LIFE, 'the same node can be listed again for another purpose')
  assert.equal(connectInFile('# Toddler\n', 'Life'), '# Toddler\n\n## Connections\n- [[Life]]\n')
  assert.equal(connectInFile('# Life\n', 'Event bus', 'Architecture'), '# Life\n\n## Connections\n\n### Architecture\n- [[Event bus]]\n')
})

test('planChanges lists nodes, notes, tags, questions and connections in words', () => {
  const before = treeFromFiles([{ path: 'life/README.md', text: '# Life\n\n- Age advances\n- ? Elders — Yes / No\n' }], [], T).areas
  const after = treeFromFiles(
    [
      { path: 'README.md', text: '# Life sim\n' },
      { path: 'life/README.md', text: '# Life\n\nWhole life.\n\n- Age advances [[Event bus]]\n- Phases fire events [[Event bus]]\n\n## Connections\n- [[Event bus]]\n' },
      { path: 'event-bus/README.md', text: '# Event bus\n\n## Connections\n- [[Life]]\n' },
    ],
    before,
    T,
  ).areas
  assert.deepEqual(planChanges(before, after), [
    'Described Life sim',
    'Added Event bus',
    'Connected Event bus and Life',
    'Updated Life',
    'Tagged “Age advances” with Event bus',
    'Noted on Life: Phases fire events (Event bus)',
    'Settled on Life: Elders',
  ])

  const grouped = (life: string) =>
    treeFromFiles([{ path: 'life/README.md', text: '# Life\n\n## Connections\n' + life }, { path: 'social/README.md', text: '# Social\n' }, { path: 'event-bus/README.md', text: '# Event bus\n' }], [], T).areas
  assert.deepEqual(planChanges(grouped('### Architecture\n- [[Event bus]]\n'), grouped('### Architecture\n- [[Event bus]]\n\n### Event categories\n- [[Social]]\n')), ['Linked Social under Life › Event categories'])
  assert.deepEqual(planChanges(grouped('### Architecture\n- [[Social]]\n'), grouped('### Event categories\n- [[Social]]\n')), ['Linked Social under Life › Event categories', 'Unlinked Social from Life › Architecture'])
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

test('planner relationships keep their direction and disambiguate matching titles by path', () => {
  const source = 'trees/housing/extension'
  const target = 'trees/people/hearts'
  const refs = [
    { path: source + '/README.md', text: '# Extension\n\nSee [Hearts](../../people/hearts/).\n\n## Relationships\n### reduces\n- [[trees/people/hearts]]' },
    { path: target + '/README.md', text: '# Hearts' },
    { path: 'trees/status/hearts/README.md', text: '# Hearts' },
    { path: 'trees/people/loan/README.md', text: '# Loan\n\n- Check [Hearts](../hearts/)\n- See [Hearts](../hearts/) again.' },
  ]
  const { areas } = treeFromFiles(refs)
  const edges = areas.flatMap(area => authoredRelationships(area, areas).map(edge => [area.name, edge.reason, edge.target]))
  assert.deepEqual(edges, [['Extension', 'reduces', target], ['Loan', 'references', target]])
})
