import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { ask, savedConnections, activeConnectionOf, reconcileConnections } from './model.ts'
import type { Connection, Project } from './model.ts'
import {
  beginPlanner,
  jobsFor,
  leadShown,
  planReady,
  runState,
} from './live.ts'
import type { Bridge, Show } from './live.ts'
import { turnPrompt } from './lead.ts'
import { memoryPlan, readNodes } from './planfs.ts'
import { buildReview, dependencyPaths, readAnnotations } from './review.ts'
import type { PlanFile } from './planfs.ts'

const T = Date.UTC(2026, 10, 26, 9)
const DIR = '/plans/shop'
const CONN: Connection = { id: 'manual', name: 'Codex', provider: 'codex', model: '' }

const show = (status: string, latest: number, active: number | null, replies: [number, string][] = []): Show => ({
  thread: {
    threadId: 'th',
    status,
    latestRunId: `run:thread:th:ordinal:${latest}`,
    activeRunId: active ? `run:thread:th:ordinal:${active}` : null,
  },
  messages: replies.map(([n, text]) => ({ role: 'assistant', runId: `run:thread:th:ordinal:${n}`, text })),
})

const MAP_FILES: PlanFile[] = [
  { path: 'shop/README.md', text: '# Shop\n\nA shop.\n\n## Pages\n- [[Checkout]]\n' },
  { path: 'checkout/README.md', text: '# Checkout\n\nCart to payment.\n\n## Notes\n- Pays through [[Payments]]\n' },
  { path: 'cart/README.md', text: '# Cart\n\nItems.\n' },
  { path: 'payments/README.md', text: '# Payments\n\nStripe.\n' },
]

function ready(): { p: Project; files: PlanFile[] } {
  const files = structuredClone(MAP_FILES)
  return { p: planReady(beginPlanner('Shop', T), DIR, files, T), files }
}

/** A message whose planner run (on thread `th`) has started from a snapshot of `files`. */
function running(p: Project, text: string) {
  const sent = ask(p, text, {}, T + 6000)
  const f = sent.p.feed.find((x) => x.id === sent.id)!
  assert.match(turnPrompt(sent.p, f, DIR, false), /New message from the user/)
  return { id: sent.id, p: { ...sent.p, feed: sent.p.feed.map(x => x.id === sent.id ? { ...x, worker: 'th', leadRun: 1, snap: 'base' } : x) } }
}

test('a reply belongs to the run that asked for it', () => {
  assert.equal(runState(show('running', 1, 1), 1).state, 'running')
  assert.equal(runState(show('completed', 2, null, [[1, 'first'], [2, 'second']]), 1).reply, 'first')
  assert.equal(runState(show('completed', 2, null, [[2, 'second']]), 2).state, 'done')
  assert.equal(runState(show('running', 1, 1), 2).state, 'queued', 'a follow-up still behind the current run')
  assert.equal(runState(show('failed', 1, null), 1).state, 'failed')
})

test('the planner reply lands on the message: draft edits become a proposal to review', () => {
  const { p: start, files } = ready()
  const draft = [...files, { path: 'gift-cards/README.md', text: '# Gift cards\n\nRedeem at checkout.\n\n## Pages\n- [[Checkout]] — redeemed here\n' }]
  const { id, p: sent } = running(start, 'Add gift cards')
  const p = leadShown(sent, show('completed', 1, null, [[1, 'Added Gift cards to Checkout.\n@review ready\n@node checkout']]), [{ id, before: files, draft }])
  const f = p.feed.find((x) => x.id === id)!
  assert.equal(f.pending, undefined)
  assert.equal(f.text, 'Added Gift cards to Checkout.')
  assert.equal(f.turn?.node, 'checkout')
  assert.deepEqual(f.turn?.review?.edits.map(e => [e.kind, e.name, e.detail]), [['Add', 'Gift cards', 'Redeem at checkout.']])
  assert.deepEqual(p.areas.map(a => a.id).sort(), ['cart', 'checkout', 'payments', 'shop'], 'nothing is saved until the proposal is applied')
  assert.deepEqual(jobsFor(p, CONN, T + 10_000), [])
  const failed = leadShown(sent, show('failed', 1, null), [{ id }]).feed.find(x => x.id === id)!
  assert.match(failed.text, /interrupted/)
})

const unusedOperation = async (): Promise<never> => {
  throw new Error('Unexpected bridge operation')
}
function testBridge(plan: Bridge['plan'], overrides: Partial<Bridge>): Bridge {
  return {
    plan,
    cancel: unusedOperation,
    detect: unusedOperation,
    connect: unusedOperation,
    cancelConnect: unusedOperation,
    start: unusedOperation,
    send: unusedOperation,
    show: unusedOperation,
    ...overrides,
  }
}

test('the runner passes the globally active connection on every start and send, and keeps edits in the draft until a conflict-free review is applied', async () => {
  const plan = memoryPlan()
  const seenConnections: Connection[] = []
  let showReply = show('running', 1, 1)
  const fake = testBridge(plan, {
    start: async (a) => (seenConnections.push(a.connection), { threadId: 'th', runId: 'run:thread:th:ordinal:1' }),
    send: async (a) => (seenConnections.push(a.connection), { threadId: 'th', runId: 'run:thread:th:ordinal:2' }),
    show: async () => showReply,
  })
  let p = beginPlanner('Shop', T)
  assert.deepEqual(p.areas, [])
  const [initJob] = jobsFor(p, CONN, T)
  p = (await initJob.run(fake))(p)
  assert.equal(p.live!.planDir, `/plans/${p.id}`)

  assert.deepEqual(await plan.read(p.id), [])
  assert.deepEqual(jobsFor(p, CONN, T), [], 'idle canvas never starts an agent')
  p = ask(p, 'Plan a shop', {}, T).p
  const [first] = jobsFor(p, CONN, T)
  p = (await first.run(fake))(p)
  assert.equal(seenConnections[0].provider, 'codex')
  assert.equal(p.feed.find((f) => f.message === 'Plan a shop')?.leadRun, 1)
  const firstId = p.feed.at(-1)!.id
  for (const f of MAP_FILES) plan.files('draft:' + p.id + '/' + firstId).set(f.path, f.text)
  showReply = show('completed', 1, null, [[1, 'Plan the shop.\n@review ready\n@node shop']])
  p = (await jobsFor(p, CONN, T + 5000)[0].run(fake))(p)
  assert.equal(p.areas.length, 0)
  const proposal = p.feed.at(-1)!.turn!.review!
  assert.equal(proposal.edits.length, 4)
  p = ask(p, 'Apply changes', { applies: firstId }, T + 5100).p
  p = (await jobsFor(p, CONN, T + 5500)[0].run(fake))(p)
  const claudeOpus: Connection = { id: 'c2', provider: 'claude', name: 'Claude Opus', model: 'opus' }
  p = ask(p, 'Replace Stripe', {}, T + 6000).p
  p = (await jobsFor(p, claudeOpus, T + 6000)[0].run(fake))(p)
  assert.deepEqual(seenConnections[1], claudeOpus)
  plan.files('draft:' + p.id + '/' + p.feed.at(-1)!.id).set('payments/README.md', '# PayPal\n')
  showReply = show('completed', 1, null, [[1, 'Payments uses Stripe.\n@conflict {"node":"payments","question":"Replace Stripe with PayPal?","options":["Keep Stripe","Switch"]}\n@review blocked\n@node payments']])
  p = (await jobsFor(p, claudeOpus, T + 10000)[0].run(fake))(p)
  assert.equal(p.areas.find(a => a.id === 'payments')!.name, 'Payments')
  const blocked = p.feed.find(f => f.message === 'Replace Stripe')!
  assert.equal(blocked.turn?.review?.conflicts[0].node, 'payments')
  const forced = ask(p, 'Apply changes', { applies: blocked.id })
  const result = (await jobsFor(forced.p, CONN, Date.now())[0].run(fake))(forced.p)
  assert.equal(result.feed.at(-1)?.text, 'This proposal needs review.')
  assert.match(plan.files(p.id).get('payments/README.md')!, /# Payments/)
})

test('reconcileConnections migrates empty or stale models to live discovered defaults', () => {
  const saved: Connection[] = [
    { id: 'c1', provider: 'codex', name: 'Codex', model: 'gpt-5.2' },
    { id: 'c2', provider: 'codex', name: 'Codex Custom', model: 'my-local-model', command: '/usr/local/bin/my-codex' },
    { id: 'c3', provider: 'claude', name: 'Claude Code', model: 'opus' },
    { id: 'c4', provider: 'claude', name: 'Claude Default', model: '' },
  ]
  const next = reconcileConnections(saved, [
    { id: 'codex', defaultModel: 'gpt-6.2-sol', models: ['gpt-6.2-sol', 'gpt-6.2-astra'], live: true },
    { id: 'claude', defaultModel: 'opus', models: ['opus', 'sonnet', 'haiku'], live: true },
  ])
  assert.equal(next[0].model, 'gpt-6.2-sol', 'stale codex model upgrades to live default')
  assert.equal(next[1].model, 'my-local-model', 'custom CLI override is left untouched')
  assert.equal(next[2].model, 'opus', 'valid live selection is preserved')
  assert.equal(next[3].model, 'opus', 'empty model fills with discovered default')

  const filtered = savedConnections([
    ...saved,
    { id: 'legacy', provider: 'antigravity' as Connection['provider'], name: 'Removed', model: '' },
    { id: 'claude-default', provider: 'claude', name: 'Preset', model: 'sonnet' },
  ])
  assert.deepEqual(filtered.map(c => c.id), ['c1', 'c2', 'c3', 'c4'], 'removed providers and legacy presets are dropped')
})

test('agent model discovery and output parsers handle live payloads and turn failures', () => {
  const req = createRequire(import.meta.url)
  const agent = req('../electron/agent.cjs')

  const codexModels = agent.parseCodexModelList([
    { model: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', isDefault: true },
    { model: 'gpt-hidden', displayName: 'Hidden', hidden: true },
    { model: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', isDefault: false },
  ])
  assert.deepEqual(codexModels, [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', isDefault: true },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra' },
  ])

  const cached = agent.parseCodexModelsCache(
    JSON.stringify({
      models: [
        { slug: 'gpt-reserve', display_name: 'Reserve', visibility: 'hide', priority: 1, supported_in_api: true },
        { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', visibility: 'list', priority: 2, supported_in_api: true },
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', priority: 1, supported_in_api: true },
      ],
    }),
  )
  assert.deepEqual(cached, [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', isDefault: true },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra' },
  ])

  const claudeResolvedModels = agent.parseClaudeInitModels([
    { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)' },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5' },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' },
  ])
  assert.deepEqual(claudeResolvedModels, [
    { id: 'opus', name: 'Opus 5.5', isDefault: true },
    { id: 'sonnet', name: 'Sonnet 5.5' },
  ])

  const claudeFallbackDefault = agent.parseClaudeInitModels([
    { value: 'default', displayName: 'Default' },
    { value: 'opus', displayName: 'Opus 5.5' },
    { value: 'sonnet', displayName: 'Sonnet 5.5' },
  ])
  assert.deepEqual(claudeFallbackDefault, [
    { id: 'opus', name: 'Opus 5.5' },
    { id: 'sonnet', name: 'Sonnet 5.5', isDefault: true },
  ])

  const claudeOut = agent.parseClaudeOutput('warning line\n{"session_id":"s-1","result":"Hello","is_error":false}\n')
  assert.deepEqual(claudeOut, { sessionId: 's-1', text: 'Hello', error: '' })

  const failed = agent.parseCodexOutput(
    [
      '{"type":"thread.started","thread_id":"th-1"}',
      '{"type":"error","message":"The gpt-5.2 model is not supported."}',
      '{"type":"turn.failed","error":{"message":"The gpt-5.2 model is not supported."}}',
    ].join('\n'),
  )
  assert.equal(failed.sessionId, 'th-1')
  assert.equal(failed.error, 'The gpt-5.2 model is not supported.')
})


test('a review retains every conflicting rule and refuses an incomplete conflict check', async () => {
  const { readAnnotations, buildReview, unresolved } = await import('./review.ts')
  const after = MAP_FILES.map(f => ({ ...f, text: f.text.replace('Stripe.', 'Cash.') }))
  const annotations = readAnnotations([
    '@step Check payment and cart rules.',
    '@change {"node":"payments","detail":"Use cash."}',
    '@conflict {"node":"payments","question":"Replace Stripe?","options":["Keep Stripe","Use cash"]}',
    '@conflict {"node":"cart","question":"Allow empty carts?","options":["Keep the minimum"]}',
    '@review blocked  ',
  ].join('\n'))
  const review = buildReview('base', MAP_FILES, after, annotations)
  assert.equal(unresolved(review), 2)
  review.conflicts[0].answer = 'Keep Stripe'
  assert.equal(unresolved(review), 1)
  assert.deepEqual(review.edits.map(e => [e.kind, e.node, e.detail]), [['Change', 'payments', 'Use cash.']])
  assert.throws(() => buildReview('base', MAP_FILES, after, readAnnotations('Done')), /conflict check/)
  assert.throws(() => buildReview('base', MAP_FILES, after, readAnnotations('@review blocked')), /without identifying/)
  assert.throws(() => readAnnotations('@conflict incomplete'))
})

test('concurrent messages steer, queue and finish independent proposals in isolated drafts', async () => {
  const plan = memoryPlan()
  const threads: string[] = []
  const cancelled: string[] = []
  const calls: { planDir: string; message: string }[] = []
  const replies = new Map<string, string>()
  const runs = new Map<string, number>()
  const backend = testBridge(plan, {
    start: async args => {
      calls.push(args)
      const id = 'worker-' + threads.length
      threads.push(id)
      runs.set(id, 1)
      return { threadId: id, runId: 'ordinal:1' }
    },
    send: async args => {
      calls.push(args)
      runs.set(args.thread, 2)
      replies.delete(args.thread)
      return { threadId: args.thread, runId: 'ordinal:2' }
    },
    cancel: async thread => { cancelled.push(thread) },
    show: async ({ thread }) => {
      const run = runs.get(thread)!
      const reply = replies.get(thread)
      const result = show(reply ? 'completed' : 'running', run, reply ? null : run, reply ? [[run, reply]] : [])
      result.thread.threadId = thread
      return result
    },
  })
  let p = beginPlanner('Shop', T)
  const seed = [{ path: 'README.md', text: '# Shop' }]
  await plan.init(p.id, seed)
  p = planReady(p, DIR, seed, T)
  let tick = T
  async function job(suffix: string) {
    tick += 2000
    const selected = jobsFor(p, CONN, tick).find(j => j.key.endsWith(suffix))
    assert.ok(selected, suffix)
    p = (await selected.run(backend))(p)
  }
  const add = (message: string) => {
    const sent = ask(p, message)
    p = sent.p
    return sent.id
  }
  const original = add('Draft a receipt with the full address.')
  const correction = add('Actually hide the street address on it.')
  const different = add('Let customers buy gift cards.')
  const followup = add('Tell me how that revised receipt will look.')
  for (const id of [original, correction, different, followup]) await job(':turn:' + id)
  assert.equal(new Set(calls.map(c => c.planDir)).size, 4)
  assert.ok(calls[1].message.includes(original))
  replies.set(threads[1], '@route steer ' + original)
  replies.set(threads[3], '@route queue ' + correction)
  await job(':show:' + followup)
  await job(':show:' + correction)
  assert.ok(!jobsFor(p, CONN, tick).some(j => j.key.endsWith(':turn:' + followup)))
  await job(':turn:' + correction)
  assert.deepEqual(cancelled, [threads[0]])
  await job(':turn:' + correction)
  assert.match(calls.at(-1)!.message, /Draft a receipt with the full address/)
  plan.files('draft:' + p.id + '/' + different).set('cards/README.md', '# Gift cards')
  replies.set(threads[2], 'Add gift cards.\n@review ready')
  await job(':show:' + different)
  const byId = (id: string) => p.feed.find(f => f.id === id)!
  assert.deepEqual(byId(different).turn?.review?.edits.map(e => e.name), ['Gift cards'])
  assert.ok(byId(correction).pending !== undefined)
  plan.files('draft:' + p.id + '/' + correction).set('receipt/README.md', '# Receipt\n\nHide the street address.')
  replies.set(threads[1], 'Hide the address.\n@review ready')
  await job(':show:' + correction)
  await job(':turn:' + followup)
  assert.match(plan.files('draft:' + p.id + '/' + followup).get('receipt/README.md')!, /Hide the street address/)
  replies.set(threads[3], 'The address will be hidden.\n@answer')
  await job(':show:' + followup)
  assert.equal(byId(followup).text, 'The address will be hidden.')
  assert.equal(byId(followup).turn?.kind, 'answer')
  assert.equal(byId(followup).turn?.review, undefined)
  assert.equal(byId(correction).turn?.review?.status, 'ready')
  assert.equal(byId(different).turn?.review?.status, 'ready')
  assert.deepEqual(await plan.read(p.id), seed)
})

test('only a read-only answer is routed to chat', () => {
  const { p, files } = ready()
  const sent = running(p, 'Tell me how payments work')
  function finish(reply: string, draft = files) {
    const out = leadShown(sent.p, show('completed', 1, null, [[1, reply]]), [{ id: sent.id, before: files, draft }])
    return out.feed.find(f => f.id === sent.id)!
  }
  assert.equal(finish('Payments use Stripe.\n@answer').turn?.kind, 'answer')
  assert.equal(finish('That rule already exists.\n@review ready').turn?.kind, 'work')
  const changed = [...files, { path: 'refunds/README.md', text: '# Refunds' }]
  assert.match(finish('Done.\n@answer', changed).text, /Expected an answer with no new edits/)
  assert.equal(finish('Add refunds.\n@answer\n@review ready', changed).turn?.review?.edits[0].name, 'Refunds')
  const blocked = finish('Which rule should apply?\n@answer\n@conflict {"node":"payments","question":"Use cash?","options":["Keep Stripe","Use cash"]}')
  assert.equal(blocked.turn?.review?.conflicts.length, 1)
  assert.equal(blocked.turn?.kind, 'work')
})

test('only user-added connections survive loading and offline plans still initialize', () => {
  const manual = { ...CONN, command: '/my/codex' }
  assert.deepEqual(savedConnections(), [])
  assert.deepEqual(savedConnections([{ ...CONN, id: 'codex-default' }, manual]), [manual])
  assert.equal(activeConnectionOf({ connections: [], activeConnection: '' }), undefined)
  const p = beginPlanner('Offline')
  assert.equal(jobsFor(p, undefined, T)[0]?.key, p.id + ':plan')
  const { p: initialized } = ready()
  assert.deepEqual(jobsFor(ask(initialized, 'Please plan').p, undefined, T), [])
})

const LIFE: PlanFile[] = [
  ['life', '# Life\n\n## Game systems\n- [[Hearts]]\n- [[Borrowing]]'],
  ['game-systems', '# Game systems'],
  ['hearts', '# Hearts'],
  ['borrowing', '# Borrowing\n\n## Limits\n- [[Hearts]] — the lender sets the limit'],
  ['parents', '# Parents\n\n## Limits\n- [[Hearts]] — at least 7'],
  ['time', '# Time'],
  ['menu', '# People menu\n\n## Screens\n- [[Borrowing]]'],
].map(([id, text]) => ({ path: id + '/README.md', text }))

test('a proposal goes stale only when something it edits or depends on changed', async () => {
  const propose = (path: string, text: string) => {
    const draft = [...LIFE.filter(f => f.path !== path), { path, text }]
    return buildReview('base', LIFE, draft, readAnnotations('@review ready'))
  }
  async function outcome(changed: PlanFile, review: ReturnType<typeof propose>) {
    const plan = memoryPlan()
    await plan.init('p', LIFE)
    const base = await plan.snapshot('p', 'base')
    await plan.write('p', changed.path, { text: changed.text })
    const depends = dependencyPaths(LIFE, await plan.read('p'), review)
    const { status: result } = await plan.applyReview('p', base, review.edits, depends)
    assert.equal(plan.files('p').get(changed.path), changed.text, 'the other edit is kept')
    return result
  }
  const parents = propose('parents/README.md', '# Parents\n\n## Limits\n- [[Hearts]] — at least 6')
  const at = (id: string, text: string) => ({ path: id + '/README.md', text })
  assert.equal(await outcome(at('menu', '# Contacts'), parents), 'applied')
  assert.equal(await outcome(at('time', '# Clock'), parents), 'applied')
  assert.equal(await outcome(at('hearts', '# Hearts\n\nCapped at 5.'), parents), 'stale', 'a node it links to changed')
  assert.equal(await outcome(at('parents', '# Guardians'), parents), 'stale')
  assert.equal(await outcome(at('limits', '# Limits\n\nHow much can be borrowed.'), parents), 'stale', 'a new category node for its relationship counts')
  const screen = propose('loan/README.md', '# Loan screen\n\n## Screens\n- [[Borrowing]]')
  assert.equal(await outcome(at('borrowing', '# Lending'), screen), 'stale', 'a link added by the proposal counts')
  assert.equal(await outcome(at('parents', '# Guardians'), screen), 'applied')
  assert.equal(propose('sound/README.md', '# Sound').edits[0].kind, 'Add')
  assert.throws(() => propose('README.md', '# Loose'), /its own folder/)
})
