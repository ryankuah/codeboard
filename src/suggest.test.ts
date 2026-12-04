import test from 'node:test'
import assert from 'node:assert/strict'
import { ask } from './model.ts'
import type { Connection, FeedItem, Project } from './model.ts'
import { jobsFor, planReady } from './live.ts'
import type { Bridge } from './live.ts'
import { memoryPlan, readNodes } from './planfs.ts'
import type { PlanFile } from './planfs.ts'
import { buildReview, readAnnotations } from './review.ts'
import type { Review } from './review.ts'
import { changedBy, decide, linkId, overlay, relationId, suggestionsBelow } from './suggest.ts'

const at = (id: string, text: string) => ({ path: id + '/README.md', text })
const SAVED: PlanFile[] = [
  at('life', '# Life\n\n## Phases of life\n- [[Toddler]]'),
  at('toddler', '# Toddler\n\n## Story arcs\nIn order.\n- [[Birth]]\n- [[Spoken stories]]\n- [[Bedtime]]'),
  at('birth', '# Birth'),
  at('spoken-stories', '# Spoken stories'),
  at('bedtime', '# Bedtime'),
  at('talking', '# Talking'),
]
const DRAFT: PlanFile[] = [
  at('life', '# Life\n\n## Phases of life\n- [[Toddler]]'),
  at('toddler', '# Toddler\n\n## Story arcs\nIn order.\n- [[Birth]]\n- [[Bedtime]]\n- [[Library]]\n\n## Milestones\n- [[Talking]]'),
  at('birth', '# Birth'),
  at('bedtime', '# Bedtime\n\nRead every night.'),
  at('library', '# Library\n\nDad takes you.'),
  at('talking', '# Talking'),
]
const feed = (review: Review, extra: Partial<FeedItem> = {}): FeedItem[] => [{ id: 'f', role: 'lead', text: '', at: 0, turn: { reply: '', review }, ...extra }]

test('open proposals are drawn in place, with removed links kept where they were', () => {
  const review = buildReview('base', SAVED, DRAFT, readAnnotations('@review ready'))
  const view = overlay(readNodes(SAVED), {}, feed(review))
  const toddler = view.areas.find(a => a.id === 'toddler')!
  assert.deepEqual(toddler.relations!.map(r => [r.name, r.links.map(l => l.node)]), [
    ['Story arcs', ['birth', 'spoken-stories', 'bedtime', 'library']],
    ['Milestones', ['talking']],
  ])
  assert.equal(view.links.get(linkId('toddler', 'Story arcs', 'spoken-stories')), 'remove')
  assert.equal(view.links.get(linkId('toddler', 'Story arcs', 'library')), 'add')
  assert.equal(view.links.get(linkId('toddler', 'Story arcs', 'birth')), undefined)
  assert.equal(view.sections.get(relationId('toddler', 'Milestones')), 'add')
  assert.deepEqual([...view.nodes].map(([id, s]) => [id, s.kind]).sort(), [
    ['bedtime', 'change'], ['library', 'add'], ['spoken-stories', 'remove'], ['toddler', 'change'],
  ])
  // A new node and a removed one go with the change that links them. An unrelated change stands alone.
  assert.deepEqual(view.nodes.get('library')!.paths.sort(), ['library/README.md', 'spoken-stories/README.md', 'toddler/README.md'])
  assert.deepEqual(view.nodes.get('library')!.together.sort(), ['Spoken stories', 'Toddler'])
  assert.deepEqual(view.nodes.get('bedtime')!.paths, ['bedtime/README.md'])
  assert.ok(suggestionsBelow(view).has('life'), 'a closed section above a suggestion says so')
  assert.ok(!suggestionsBelow(view).has('birth'))
})

test('conflicts lock accepting but not rejecting, and an update locks both', () => {
  const blocked = buildReview('base', SAVED, DRAFT, readAnnotations('@conflict {"node":"bedtime","question":"Keep it?","options":["Yes","No"]}\n@review blocked'))
  const s = overlay(readNodes(SAVED), {}, feed(blocked)).nodes.get('bedtime')!
  assert.match(s.locked!, /conflicts/)
  assert.equal(s.busy, undefined)
  const updating = overlay(readNodes(SAVED), {}, feed(blocked), () => true).nodes.get('bedtime')!
  assert.equal(updating.busy, true)
})

test('deciding every suggestion finishes the proposal', () => {
  const review = buildReview('base', SAVED, DRAFT, readAnnotations('@review ready'))
  decide(review, ['bedtime/README.md'], 'rejected')
  assert.equal(review.status, 'ready')
  const view = overlay(readNodes(SAVED), {}, feed(review))
  assert.ok(!view.nodes.has('bedtime'), 'a rejected suggestion leaves the board')
  decide(review, review.edits.map(e => e.path), 'accepted')
  assert.equal(review.status, 'applied')
  assert.equal(review.edits.find(e => e.node === 'bedtime')!.state, 'rejected', 'a decision stands')
  const none = buildReview('base', SAVED, DRAFT, readAnnotations('@review ready'))
  decide(none, none.edits.map(e => e.path), 'rejected')
  assert.equal(none.status, 'discarded')
})

test('accepting one suggestion saves only its files and leaves the rest ready to accept', async () => {
  const plan = memoryPlan()
  const conn: Connection = { id: 'c', name: 'Codex', provider: 'codex', model: '' }
  const b = { plan } as unknown as Bridge
  let p: Project = { id: 'p', name: 'Life', areas: [], feed: [], live: { linkedAt: 0 } }
  await plan.init('p', SAVED)
  p = planReady(p, '/plans/p', SAVED, 0)
  const base = await plan.snapshot('p', 'base')
  const review = buildReview(base, SAVED, DRAFT, readAnnotations('@review ready'))
  p = { ...p, feed: feed(review) }
  p = ask(p, 'Accept suggestion', { applies: 'f', accepts: ['bedtime/README.md'] }).p
  p = (await jobsFor(p, conn, Date.now())[0].run(b))(p)
  assert.equal(plan.files('p').get('bedtime/README.md'), '# Bedtime\n\nRead every night.')
  assert.equal(plan.files('p').get('library/README.md'), undefined)
  let after = p.feed.find(f => f.id === 'f')!.turn!.review!
  assert.equal(after.status, 'ready')
  assert.notEqual(after.base, base, 'the rest is now checked against the plan with the accepted edit')
  assert.deepEqual(after.edits.filter(e => e.state).map(e => [e.node, e.state]), [['bedtime', 'accepted']])
  p = ask(p, 'Accept suggestion', { applies: 'f', accepts: ['library/README.md', 'spoken-stories/README.md', 'toddler/README.md'] }).p
  p = (await jobsFor(p, conn, Date.now())[0].run(b))(p)
  after = p.feed.find(f => f.id === 'f')!.turn!.review!
  assert.equal(after.status, 'applied')
  assert.equal(plan.files('p').get('spoken-stories/README.md'), undefined)
  assert.match(plan.files('p').get('toddler/README.md')!, /\[\[Library\]\]/)
})

test('a request marks the nodes it changed, leaving out rejected edits, or else the node it was about', () => {
  const review = buildReview('base', SAVED, DRAFT, readAnnotations('@review ready'))
  const item: FeedItem = { id: 'f', role: 'lead', text: '', at: 0, here: 'toddler', turn: { kind: 'work', reply: '', review } }
  const all = changedBy(item)
  assert.deepEqual([...all].sort(), [...new Set(review.edits.map(e => e.node))].sort())
  decide(review, review.edits.filter(e => e.node === 'bedtime').map(e => e.path), 'rejected')
  assert.deepEqual(changedBy(item), all.filter(n => n !== 'bedtime'))
  assert.deepEqual(changedBy({ id: 'a', role: 'lead', text: '', at: 0, here: 'toddler', turn: { kind: 'answer', node: 'library', reply: 'Yes' } }), ['library'])
  assert.deepEqual(changedBy({ id: 'w', role: 'lead', text: 'Working…', at: 0, pending: 0 }), [])
})
