import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { ask, defaultConnections, reconcileConnections } from './model.ts'
import type { Connection, Project } from './model.ts'
import {
  beginPlanner,
  jobsFor,
  leadShown,
  leadStarted,
  mapAsked,
  planReady,
  runState,
  turnSent,
} from './live.ts'
import type { Bridge, Show } from './live.ts'
import { turnPrompt } from './lead.ts'
import { buildReviewedMap, checkReviewedTree, decideSplit, nextBranch, reviseSplit } from './guided.ts'
import { memoryPlan, readmeOf } from './planfs.ts'
import type { PlanFile } from './planfs.ts'

const T = Date.UTC(2026, 10, 26, 9)
const DIR = '/plans/shop'
const CONN: Connection = defaultConnections()[0]

// A planner whose guided tree has been approved and is ready to write.
const readyToWrite = () => {
  const p = beginPlanner({ title: 'Shop', root: '/repo/shop', about: 'A shop for prints' }, 0, T)
  p.live!.setup!.guide = {
    about: 'A shop for prints',
    nodes: [
      { id: '.', name: 'Shop' },
      { id: 'checkout', name: 'Checkout', parent: '.' },
      { id: 'checkout/cart', name: 'Cart', parent: 'checkout' },
      { id: 'shared/payments', name: 'Payments' },
    ],
    reviewed: ['.', 'checkout', 'checkout/cart', 'shared/payments'],
    writing: true,
  }
  p.live!.map = 'start'
  return p
}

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
  { path: 'README.md', text: '---\nfiles: [app/page.tsx]\nstack: [Next.js]\n---\n# Shop\n\nA shop.\n' },
  { path: 'checkout/README.md', text: '---\nordered: true\nuses: [shared/payments]\n---\n# Checkout\n\nCart to payment.\n' },
  { path: 'checkout/cart/README.md', text: '# Cart\n\nItems.\n' },
  { path: 'shared/payments/README.md', text: '# Payments\n\nStripe.\n' },
]

function ready(): { p: Project; files: PlanFile[] } {
  const files = structuredClone(MAP_FILES)
  let p = planReady(readyToWrite(), DIR, [{ path: 'README.md', text: '# Shop\n' }], undefined, T)
  p = mapAsked(leadStarted(p, { threadId: 'th', runId: 'run:thread:th:ordinal:1' }, T), 1)
  p = leadShown(p, show('completed', 1, null, [[1, 'Mapped Shop.']]), T + 5000, { map: files, turns: [] })
  return { p, files }
}

function viaLead(p: Project, text: string, reply: string, run: number, before: PlanFile[], after: PlanFile[]) {
  const sent = ask(p, text, {}, T + 6000)
  const f = sent.p.feed.find((x) => x.id === sent.id)!
  assert.match(turnPrompt(sent.p, f, DIR, false), /New message from the user/)
  const q = turnSent(sent.p, sent.id, run)
  return leadShown(q, show('completed', run, null, [[run, reply]]), T + 9000, { turns: [{ id: sent.id, before, after }] })
}

test('a reply belongs to the run that asked for it', () => {
  assert.equal(runState(show('running', 1, 1), 1).state, 'running')
  assert.equal(runState(show('completed', 2, null, [[1, 'first'], [2, 'second']]), 1).reply, 'first')
  assert.equal(runState(show('completed', 2, null, [[2, 'second']]), 2).state, 'done')
  assert.equal(runState(show('running', 1, 1), 2).state, 'queued', 'a follow-up still behind the current run')
  assert.equal(runState(show('failed', 1, null), 1).state, 'failed')
})

test('creating a planner initializes the plan folder, runs setup, then sends messages one at a time', () => {
  let p = readyToWrite()
  assert.deepEqual(p.areas.map((a) => a.name), ['Shop'], 'just the root until mapped')
  assert.deepEqual(jobsFor(p, CONN, T).map((j) => j.key), [`${p.id}:plan`], 'the plan folder comes first')

  p = planReady(p, DIR, [{ path: 'README.md', text: '# Shop\n' }], undefined, T)
  p = ask(p, 'Add gift cards', {}, T).p
  assert.deepEqual(jobsFor(p, CONN, T).map((j) => j.key), [`${p.id}:lead`], 'the map goes first')

  p = mapAsked(leadStarted(p, { threadId: 'th', runId: 'run:thread:th:ordinal:1' }, T), 1)
  assert.ok(!jobsFor(p, CONN, T + 4000).some((j) => j.key.includes(':turn:')), 'no message goes out while mapping')

  p = leadShown(p, show('completed', 1, null, [[1, 'Mapped Shop.']]), T + 5000, { map: MAP_FILES, turns: [] })
  assert.equal(p.live!.map, 'done')
  assert.deepEqual(p.areas.map((a) => a.name), ['Shop', 'Checkout', 'Cart', 'Payments'])
  assert.deepEqual(p.areas.find((a) => a.name === 'Checkout')!.uses, ['shared/payments'])

  p = ask(p, 'And a wishlist', {}, T + 5100).p
  const turns = jobsFor(p, CONN, T + 6000).filter((j) => j.key.includes(':turn:'))
  assert.equal(turns.length, 1, 'one message at a time')
  const first = p.feed.find((f) => f.message === 'Add gift cards')!
  assert.equal(turns[0].key, `${p.id}:turn:${first.id}`)
  p = turnSent(p, first.id, 2)
  assert.ok(!jobsFor(p, CONN, T + 7000).some((j) => j.key.includes(':turn:')), 'the next waits for the reply')
})

test('the lead reply lands on the message: folder edits become changes', () => {
  const { p: start, files } = ready()
  const after = [...files, { path: 'checkout/gift-cards/README.md', text: '# Gift cards\n\nRedeem at checkout.\n' }]
  const p = viaLead(start, 'Add gift cards', 'Added Gift cards to Checkout.\n@node checkout', 2, files, after)
  const f = p.feed.find((x) => x.message === 'Add gift cards')!
  assert.equal(f.pending, undefined)
  assert.equal(f.text, 'Added Gift cards to Checkout.')
  assert.deepEqual(f.turn!.changes, ['Added Gift cards under Checkout'])
  assert.deepEqual(jobsFor(p, CONN, T + 10_000), [])
})

const unusedOperation = async (): Promise<never> => {
  throw new Error('Unexpected bridge operation')
}
function testBridge(plan: Bridge['plan'], overrides: Partial<Bridge>): Bridge {
  return {
    plan,
    detect: unusedOperation,
    pickFolder: unusedOperation,
    start: unusedOperation,
    send: unusedOperation,
    show: unusedOperation,
    ...overrides,
  }
}

test('the runner passes the globally active connection on every start and send, and restores on conflict', async () => {
  const plan = memoryPlan()
  const seenConnections: Connection[] = []
  let showReply = show('running', 1, 1)
  const fake = testBridge(plan, {
    start: async (a) => (seenConnections.push(a.connection), { threadId: 'th', runId: 'run:thread:th:ordinal:1' }),
    send: async (a) => (seenConnections.push(a.connection), { threadId: 'th', runId: 'run:thread:th:ordinal:2' }),
    show: async () => showReply,
  })
  let p = readyToWrite()
  const [initJob] = jobsFor(p, CONN, T)
  p = (await initJob.run(fake))(p)
  assert.equal(p.live!.planDir, `/plans/${p.id}`)

  const [leadJob] = jobsFor(p, CONN, T)
  p = (await leadJob.run(fake))(p)
  assert.equal(seenConnections[0].provider, 'codex')
  assert.equal(p.live!.map, 'reading')

  for (const f of MAP_FILES) plan.files(p.id).set(f.path, f.text)
  showReply = show('completed', 1, null, [[1, 'Mapped Shop.']])
  p = (await jobsFor(p, CONN, T + 5000)[0].run(fake))(p)
  assert.equal(p.live!.map, 'done')

  // Switch active connection to Claude Code (opus) and send a conflicting message.
  const claudeOpus: Connection = { id: 'c2', provider: 'claude', name: 'Claude Opus', model: 'opus' }
  p = ask(p, 'Replace Stripe', {}, T + 6000).p
  p = (await jobsFor(p, claudeOpus, T + 6000).find((j) => j.key.includes(':turn:'))!.run(fake))(p)
  assert.deepEqual(seenConnections[1], claudeOpus, 'active global connection applies to subsequent chats')

  plan.files(p.id).set('shared/payments/README.md', '# PayPal\n\nSwitched prematurely.\n')
  showReply = show('completed', 2, null, [[2, 'Payments uses Stripe.\n@node shared/payments\n@ask Replace Stripe with PayPal?\n@option Keep Stripe\n@option Switch']])
  p = (await jobsFor(p, claudeOpus, Date.now() + 10_000).find((j) => j.key.endsWith(':lead:show'))!.run(fake))(p)
  assert.equal(p.areas.find((a) => a.id === 'shared/payments')!.name, 'Payments', 'folder restored to pre-turn snapshot')
  assert.match(plan.files(p.id).get('shared/payments/README.md')!, /# Payments/)
})

test('guided setup reviews every branch in level order, supports undo, and keeps the exact custom hierarchy', () => {
  let p = beginPlanner({ title: 'Shop', root: '/shop', about: 'A shop for prints' }, 0, T)
  const suggest = (text: string) => {
    p = mapAsked(leadStarted(p, { threadId: 'th' }, T), 1)
    p = leadShown(p, show('completed', 1, null, [[1, text]]), T, { map: [MAP_FILES[0]], turns: [] })
  }
  suggest('Two useful perspectives.\n@split Journey\n@child Browse\n@child Buy\n@split Layers\n@child UI\n@child Services')
  const guide = () => p.live!.setup!.guide
  assert.equal(guide().choices!.length, 2)
  assert.equal(guide().nodes.length, 1, 'suggestions stay provisional')
  p = decideSplit(p, '.', ['Shared', 'A-B', 'A B'])
  assert.deepEqual(guide().nodes.map((n) => n.id), ['.', 'shared-area', 'a-b', 'a-b-2'])
  assert.equal(buildReviewedMap(p), p, 'unfinished branches cannot be finalized')
  suggest('@leaf')
  p = decideSplit(p, 'shared-area', ['UI'])
  suggest('@leaf')
  p = decideSplit(p, 'a-b', [])
  suggest('@leaf')
  p = decideSplit(p, 'a-b-2', [])
  suggest('@leaf')
  p = decideSplit(p, 'shared-area/ui', [])
  assert.equal(nextBranch(guide()), undefined)
  p = reviseSplit(p)
  assert.equal(nextBranch(guide())!.id, 'shared-area/ui')
  p = decideSplit(p, 'shared-area/ui', [])
  p = buildReviewedMap(p)
  const files = guide().nodes.map((n) => ({ path: readmeOf(n.id), text: (n.id === '.' ? '---\norder: [shared-area, a-b, a-b-2]\n---\n' : '') + '# ' + n.name + '\n' }))
  assert.equal(checkReviewedTree(guide(), files), undefined)
  assert.ok(checkReviewedTree(guide(), files.slice(1)))
  assert.ok(checkReviewedTree(guide(), [...files, { path: 'extra/README.md', text: '# Extra' }]))
  assert.ok(checkReviewedTree(guide(), files.map((f) => ({ ...f, text: f.text.replace('shared-area, a-b', 'a-b, shared-area') }))))
  p = mapAsked(p, 2)
  p = leadShown(p, show('completed', 2, null, [[2, 'Built the map.']]), T, { map: files, turns: [] })
  assert.equal(p.live!.map, 'done')
  assert.equal(p.areas.length, 5)
})

test('an unapproved branch in the final write is rolled back and the approved draft survives retry', async () => {
  const plan = memoryPlan()
  let p = beginPlanner({ title: 'Shop', root: '/shop', about: 'A shop for prints' }, 0, T)
  const { dir } = await plan.init(p.id, [MAP_FILES[0]])
  p = planReady(p, dir, [MAP_FILES[0]], undefined, T)
  p.live!.map = 'choosing'
  p = buildReviewedMap(decideSplit(p, '.', []))
  const snap = await plan.snapshot(p.id, 'Before final write')
  p = mapAsked(leadStarted(p, { threadId: 'th' }, T), 1, snap)
  plan.files(p.id).set('unapproved/README.md', '# Extra')
  const b = testBridge(plan, { show: async () => show('completed', 1, null, [[1, 'Done']]) })
  p = (await jobsFor(p, CONN, T + 5000)[0].run(b))(p)
  assert.equal(p.live!.map, 'failed')
  assert.equal(plan.files(p.id).has('unapproved/README.md'), false)
  assert.deepEqual(p.live!.setup!.guide.reviewed, ['.'])
  p = mapAsked(p, 2)
  p = leadShown(p, show('completed', 2, null, [[2, 'Done']]), T, { map: [MAP_FILES[0]], turns: [] })
  assert.equal(p.live!.map, 'done', 'a root-only map is a valid user decision')
})

test('reconcileConnections migrates empty or stale models to live discovered defaults', () => {
  const saved: Connection[] = [
    { id: 'c1', provider: 'codex', name: 'Codex', model: 'gpt-5.2' },
    { id: 'c2', provider: 'codex', name: 'Codex Custom', model: 'my-local-model', command: '/usr/local/bin/my-codex' },
    { id: 'c3', provider: 'claude', name: 'Claude Code', model: 'opus' },
    { id: 'c4', provider: 'antigravity', name: 'Google Antigravity', model: '' },
  ]
  const next = reconcileConnections(saved, [
    { id: 'codex', defaultModel: 'gpt-6.2-sol', models: ['gpt-6.2-sol', 'gpt-6.2-astra'], live: true },
    { id: 'claude', defaultModel: 'sonnet', models: ['sonnet', 'opus', 'haiku'], live: true },
    { id: 'antigravity', defaultModel: 'gemini-4-neon', models: ['gemini-4-neon', 'gemini-4-carbon'], live: true },
  ])
  assert.equal(next[0].model, 'gpt-6.2-sol', 'stale codex model upgrades to live default')
  assert.equal(next[1].model, 'my-local-model', 'custom CLI override is left untouched')
  assert.equal(next[2].model, 'opus', 'valid live selection is preserved')
  assert.equal(next[3].model, 'gemini-4-neon', 'empty model fills with discovered default')
})

test('agent model discovery and Codex output parsers handle live payloads and turn failures', () => {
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

  const claudeModels = agent.parseClaudeInitModels([
    { value: 'default', displayName: 'Default' },
    { value: 'opus', displayName: 'Opus 5.5' },
    { value: 'sonnet', displayName: 'Sonnet 5.5' },
  ])
  assert.deepEqual(claudeModels, [
    { id: 'opus', name: 'Opus 5.5' },
    { id: 'sonnet', name: 'Sonnet 5.5', isDefault: true },
  ])

  const agyModels = agent.parseAntigravitySessionModels({
    configOptions: [
      {
        id: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        ],
      },
    ],
  })
  assert.deepEqual(agyModels, [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', isDefault: true },
    { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
  ])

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

