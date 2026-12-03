import test from 'node:test'
import assert from 'node:assert/strict'
import { createNode, deleteNode, linkInFile, linkNode, saveNode } from './edit.ts'
import { memoryPlan, readNodes } from './planfs.ts'
import type { PlanEdit, PlanFile } from './planfs.ts'

const node = (id: string, text: string): PlanFile => ({ path: id + '/README.md', text })
const files: PlanFile[] = [
  node('life', '# Life\n\nA game.\n\n## Phases of life\nPhases.\n- [[Toddler stage]]\n\n## Notes\n- Keep [[Toddler stage]] short\n'),
  node('phases-of-life', '# Phases of life'),
  node('toddler-stage', '# Toddler stage\n\n## Inventory\n- [[Blankie]] — added to your items\n  in your colour\n- [[Toy]]'),
  node('blankie', '# Blankie\n\n![Pic](pic.png)'), { path: 'blankie/pic.png', text: 'id1' },
  node('toy', '# Toy'),
]
const apply = (changes: PlanEdit[]) => {
  const out = new Map(files.map(f => [f.path, f.text]))
  for (const c of changes) {
    assert.equal(out.get(c.path) ?? null, c.before)
    if (c.text === null) out.delete(c.path)
    else out.set(c.path, c.text)
  }
  return [...out].map(([path, text]) => ({ path, text }))
}
const areasOf = (changes: PlanEdit[]) => readNodes(apply(changes))

test('a link goes at the end of its section, or in a new section with its line', () => {
  assert.equal(linkInFile('# A\n\n## Parts\n- [[B]]\n\n## Notes\n- x\n', 'parts', 'C', 'third'), '# A\n\n## Parts\n- [[B]]\n- [[C]] — third\n\n## Notes\n- x\n')
  assert.equal(linkInFile('# A\n', 'Parts', 'C', '', 'What A is made of.'), '# A\n\n## Parts\nWhat A is made of.\n- [[C]]\n')
})

test('adding to a section creates the node and the category node, or links an existing node', () => {
  const made = linkNode(files, 'toddler-stage', 'Story arcs', 'Birth', { description: 'Choose your name.', note: 'first' })
  assert.equal(made.id, 'birth')
  const areas = areasOf(made.changes)
  assert.deepEqual(areas.find(a => a.id === 'toddler-stage')!.relations!.at(-1), { name: 'Story arcs', type: 'story-arcs', links: [{ node: 'birth', note: 'first' }] })
  assert.equal(areas.find(a => a.id === 'birth')!.summary, 'Choose your name.')
  const existing = linkNode(files, 'life', 'Phases of life', 'blankie')
  assert.deepEqual(existing.changes.map(c => c.path), ['life/README.md'], 'an existing node is linked by its title, and the category already exists')
  assert.match(existing.changes[0].text!, /- \[\[Toddler stage\]\]\n- \[\[Blankie\]\]\n/)
  assert.deepEqual(linkNode(files, 'life', 'Phases of life', 'Toddler stage').changes, [], 'linking twice changes nothing')
  assert.throws(() => linkNode(files, 'life', 'Parts', 'Life'), /itself/)
  assert.deepEqual(createNode(files, 'Events', 'Things that happen.').changes, [{ path: 'events/README.md', before: null, text: '# Events\n\nThings that happen.\n' }])
  assert.deepEqual(createNode(files, 'toy').changes, [])
})

test('renaming a node carries its new title into links and relationship headings', () => {
  const renamed = areasOf(saveNode(files, 'toddler-stage', '# Toddlerhood\n\n## Inventory\n- [[Blankie]]'))
  assert.deepEqual(renamed.find(a => a.id === 'life')!.relations![0].links, [{ node: 'toddler-stage' }])
  const category = apply(saveNode(files, 'phases-of-life', '# Life phases'))
  assert.match(category.find(f => f.path === 'life/README.md')!.text, /## Life phases\nPhases\.\n- \[\[Toddler stage\]\]/)
  assert.match(category.find(f => f.path === 'life/README.md')!.text, /- Keep \[\[Toddler stage\]\] short/)
})

test('deleting a node removes its files and every link to it, keeping notes', () => {
  const changes = deleteNode(files, 'blankie')
  assert.deepEqual(changes.map(c => [c.path, c.text === null]).sort(), [['blankie/README.md', true], ['blankie/pic.png', true], ['toddler-stage/README.md', false]])
  assert.equal(changes.find(c => c.path === 'toddler-stage/README.md')!.text, '# Toddler stage\n\n## Inventory\n- [[Toy]]')
  const gone = deleteNode(files, 'toddler-stage')
  assert.match(gone.find(c => c.path === 'life/README.md')!.text!, /## Phases of life\nPhases\.\n\n## Notes\n- Keep \[\[Toddler stage\]\] short/)
})

test('a hand edit is refused when a file changed since it was read', async () => {
  const store = memoryPlan()
  await store.init('p', files)
  const { changes } = linkNode(files, 'life', 'Phases of life', 'Toy')
  await store.write('p', 'life/README.md', { text: '# Life\n' })
  await assert.rejects(store.edit('p', changes, 'Link Toy'), /changed/)
  assert.equal(store.files('p').get('life/README.md'), '# Life\n')
})
