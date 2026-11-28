import test from 'node:test'
import assert from 'node:assert/strict'
import {
  filesFromAreas,
  parseFrontmatter,
  parseNode,
  planChanges,
  resolveNodeLink,
  resolvePlanPath,
  splitFrontmatter,
  treeFromFiles,
} from './planfs.ts'
import type { PlanFile } from './planfs.ts'
import { normalizeKinds } from './lead.ts'

const T = Date.UTC(2026, 10, 27, 9)

const SAMPLE: PlanFile[] = [
  {
    path: 'README.md',
    text: [
      '---',
      'files: [app/index.tsx]',
      'stack: [Expo, TypeScript]',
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
  {
    path: 'life-stages/README.md',
    text: '# Life stages\n\nWhat happens when.\n',
  },
  {
    path: 'life-stages/infancy/README.md',
    text: '---\nuses: [event-engine]\n---\n# Infancy\n\nFirst year.\n',
  },
  {
    path: 'life-stages/infancy/first-words/README.md',
    text: '# First words\n\nType a word.\n',
  },
  {
    path: 'event-engine/README.md',
    text: [
      '---',
      'uses: [shared/save-data, ghost]',
      'optional: [minigames]',
      'ordered: true',
      'order: [arcs]',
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
      '## Must',
      '- Never repeat a one-shot beat',
      '',
      '## How it works',
      '',
      'Each year filters beats by age and checks [Save data](../shared/save-data/).',
      '',
    ].join('\n'),
  },
  {
    path: 'event-engine/arcs/README.md',
    text: '# Arcs\n\nMulti-step stories.\n',
  },
  {
    path: 'minigames/README.md',
    text: '# Minigames\n\nOptional games.\n\n## Open questions\n- Keep minigames in the text version? — Yes / No\n',
  },
  {
    path: 'shared/README.md',
    text: '# Core\n\nShared systems.\n',
  },
  {
    path: 'shared/save-data/README.md',
    text: '# Save data\n\nLocal storage.\n',
  },
]

test('frontmatter and node markdown parse cleanly', () => {
  const fm = parseFrontmatter('uses: [shared/payments, catalog] # deps\nordered: true\nwords:\n  group: flow\n  icon: house\n')
  assert.deepEqual(fm.uses, ['shared/payments', 'catalog'])
  assert.equal(fm.ordered, true)
  assert.deepEqual(fm.words, { group: 'flow', icon: 'house' })

  const split = splitFrontmatter('---\nfiles: [a.ts]\n---\n# Title\n\nBody.\n')
  assert.deepEqual(split.fm.files, ['a.ts'])
  assert.equal(split.body, '# Title\n\nBody.\n')

  const n = parseNode('event-engine', SAMPLE[4].text)
  assert.equal(n.name, 'Event engine')
  assert.equal(n.summary, 'Runs story beats.')
  assert.equal(n.notes.length, 3)
  assert.match(n.page, /^## Must\n\n- Never repeat a one-shot beat/)
  assert.match(n.page, /## How it works/)
})

test('treeFromFiles builds the tree, resolves links, orders children, and carries vocab', () => {
  const tree = treeFromFiles(SAMPLE, [], T)
  const areas = normalizeKinds(tree.areas)
  const byId = (id: string) => areas.find((a) => a.id === id)!
  assert.equal(byId('.').kind, 'root')
  assert.equal(byId('life-stages').kind, 'section')
  assert.equal(byId('life-stages/infancy').kind, 'flow')
  assert.equal(byId('life-stages/infancy/first-words').kind, 'step')
  assert.equal(byId('event-engine').kind, 'flow')
  assert.equal(byId('shared/save-data').kind, 'foundation')
  assert.deepEqual(byId('event-engine').uses, ['shared/save-data', 'minigames'])
  assert.deepEqual(byId('event-engine').soft, ['minigames'])
  assert.equal(byId('minigames').open?.[0].q, 'Keep minigames in the text version?')
  assert.deepEqual(byId('minigames').open?.[0].options, ['Yes', 'No'])
  assert.equal(tree.vocab?.group, 'system')
  assert.equal(tree.vocab?.sharedTitle, 'Core')
  assert.deepEqual(tree.stack, ['Expo', 'TypeScript'])
})

test('filesFromAreas round-trips a tree through markdown files', () => {
  const first = treeFromFiles(SAMPLE, [], T)
  const { files } = filesFromAreas(normalizeKinds(first.areas), { stack: first.stack, overview: first.overview })
  const again = treeFromFiles(files, [], T)
  assert.deepEqual(
    again.areas.map((a) => a.name),
    first.areas.map((a) => a.name),
  )
  assert.deepEqual(
    again.areas.find((a) => a.id === 'event-engine')?.uses,
    first.areas.find((a) => a.id === 'event-engine')?.uses,
  )
})

test('planChanges describes additions, breakouts, moves, renames, and html visualizations', () => {
  const before = normalizeKinds(treeFromFiles(SAMPLE, [], T).areas)
  const edited = SAMPLE.map((f) => {
    if (f.path === 'event-engine/README.md') {
      return {
        ...f,
        text:
          f.text
            .replace('- Beats can branch on choices\n', '')
            .replace('- Arcs span several years\n', '')
            .trimEnd() + '\n\n## Beat flow\n\n![Beat flow](flow.html)\n',
      }
    }
    if (f.path === 'shared/save-data/README.md') return { ...f, text: '# Saves\n\nLocal storage.\n' }
    return f
  }).concat([
    {
      path: 'event-engine/branching/README.md',
      text: '# Branching\n\nChoices and arcs.\n\n## Details\n- Beats can branch on choices\n- Arcs span several years\n',
    },
  ])
  const after = normalizeKinds(treeFromFiles(edited, before, T + 1000).areas)
  const changes = planChanges(before, after, 'Core')
  assert.ok(changes.includes('Broke 2 details of Event engine out into Branching'))
  assert.ok(changes.includes('Added a visualization to Event engine: Beat flow'))
  assert.ok(changes.includes('Renamed Save data to Saves'))
})

test('relative plan paths and node links resolve safely within the plan folder', () => {
  const areas = normalizeKinds(treeFromFiles(SAMPLE, [], T).areas)
  assert.equal(resolvePlanPath('event-engine', 'flow.html'), 'event-engine/flow.html')
  assert.equal(resolvePlanPath('event-engine', '../shared/save-data/diagram.png'), 'shared/save-data/diagram.png')
  assert.equal(resolvePlanPath('.', 'mockup.png'), 'mockup.png')
  assert.equal(resolvePlanPath('event-engine', '../../etc/passwd'), undefined)
  assert.equal(resolvePlanPath('event-engine', 'repo:src/app.ts'), undefined)

  assert.equal(resolveNodeLink('../shared/save-data/', 'event-engine', areas)?.id, 'shared/save-data')
  assert.equal(resolveNodeLink('arcs/README.md', 'event-engine', areas)?.id, 'event-engine/arcs')
  assert.equal(resolveNodeLink('..', 'event-engine/arcs', areas)?.id, 'event-engine')
  assert.equal(resolveNodeLink('repo:src/app.ts', 'event-engine', areas), undefined)
  assert.equal(resolveNodeLink('https://example.com', 'event-engine', areas), undefined)
})

test('a node is a title and bullets: ? marks open questions and all other bullets stay notes in file order', () => {
  const n = parseNode(
    'checkout',
    [
      '# Checkout',
      '',
      '- Takes cards and PayPal',
      '- must: One gift card per order',
      '- ? Support more than one currency? — Yes / Later | No',
      '- Totals include tax',
      '',
    ].join('\n'),
  )
  assert.equal(n.name, 'Checkout')
  assert.deepEqual(
    n.items.map((i) => [i.kind, i.text]),
    [
      ['note', 'Takes cards and PayPal'],
      ['note', 'must: One gift card per order'],
      ['open', 'Support more than one currency?'],
      ['note', 'Totals include tax'],
    ],
  )
  assert.deepEqual(n.items[2].options, ['Yes', 'Later', 'No'])
  assert.equal(n.open[0].q, 'Support more than one currency?')
  assert.deepEqual(
    n.notes.map((x) => x.text),
    ['Takes cards and PayPal', 'must: One gift card per order', 'Totals include tax'],
  )
})

test('an old-format node shows its summary and known sections as bullets, keeping user-defined sections on the page', () => {
  const n = parseNode(
    'event-engine',
    [
      '# Event engine',
      '',
      'Runs story beats.',
      '',
      '## Details',
      '- Picks the next beat by age',
      '',
      '## Must',
      '- Never repeat a one-shot beat',
      '',
      '## Open questions',
      '- Allow skipping beats? — Yes / No',
      '',
      '## How it works',
      '',
      'Kept on the page, not the card.',
      '',
    ].join('\n'),
  )
  assert.deepEqual(
    n.items.map((i) => [i.kind, i.text]),
    [
      ['note', 'Runs story beats.'],
      ['note', 'Picks the next beat by age'],
      ['open', 'Allow skipping beats?'],
    ],
  )
  assert.match(n.page ?? '', /## Must\n\n- Never repeat a one-shot beat/)
  assert.match(n.page ?? '', /How it works/)
})
