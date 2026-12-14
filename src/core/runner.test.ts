import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { addThread, patchThreadProps } from './board.ts'
import { cardOf, emptyBoard, normalizeBoard, threadPropsOf } from './model.ts'
import { Runner } from './runner.ts'
import type { AgentApi, AgentEvent } from './runner.ts'

function setup() {
  const thread = addThread(emptyBoard('p'), { x: 0, y: 0 })
  let board = thread.board
  const id = thread.id
  const sent: string[] = []
  const cancelled: string[] = []
  const steers: string[] = []
  let emit: (ev: AgentEvent) => void
  async function start({ message }: { message: string }) {
    sent.push(message)
    return { threadId: 'native', runId: String(sent.length) }
  }
  const agent: AgentApi = {
    start, send: start,
    async cancel(_, run) { cancelled.push(run!) },
    async steer(args) { steers.push(args.runId + ':' + args.message) },
    async show() { return { thread: { threadId: 'native', status: 'running' }, messages: [] } },
    onEvent(cb) { emit = cb; return () => {} },
  }
  const runner = new Runner({
    agent: () => agent,
    connection: () => ({ id: 'c', name: 'Codex', provider: 'codex', model: '' }),
    board: () => board,
    codebasePath: () => '/repo',
    commit: (_, fn) => { board = fn(board) },
  })
  return {
    runner, id, sent, cancelled, steers,
    props: () => threadPropsOf(cardOf(board, id)),
    complete: (runId: string) => emit({ type: 'completed', threadId: 'native', runId, text: 'OK' }),
  }
}

test('steer stays in one turn, follow-ups are FIFO, and stop preserves the remaining queue', async (t) => {
  const { runner, id, sent, cancelled, steers, props, complete } = setup()
  t.after(() => runner.dispose())
  runner.send('p', id, 'one')
  runner.send('p', id, 'two')
  runner.send('p', id, 'skip')
  runner.send('p', id, 'three')
  await tick()
  runner.removeQueued('p', id, props().queue![1].id)
  const first = props().messages[1].id
  await runner.steer('p', id, first, 'use Resume.pdf', [{ kind: 'card', id: 'cv', title: 'Resume.pdf', offset: 4 }])
  assert.match(steers[0], /^1:use Resume.pdf[\s\S]*id="cv"/)
  assert.equal(props().messages[0].refs?.[0].offset, 9)
  assert.deepEqual(sent, ['one'])
  complete('1')
  await tick()
  assert.deepEqual(sent, ['one', 'two'])
  const second = props().messages[3].id
  runner.cancel('p', id, second)
  assert.deepEqual(cancelled, ['2'])
  assert.equal(props().queue?.[0].text, 'three')
  await assert.rejects(runner.steer('p', id, second, 'too late'))
  runner.send('p', id, 'separate turn')
  await tick()
  complete('3')
  assert.equal(props().queue?.[0].text, 'three', 'a later unrelated turn does not unpause the queue')
  runner.resumeQueue('p', id)
  await tick()
  complete('2')
  assert.equal(props().messages[3].status, 'cancelled')
  assert.equal(props().messages[7].status, 'running')
  complete('4')
  assert.deepEqual(sent, ['one', 'two', 'separate turn', 'three'])
  assert.equal(props().queue, undefined)
})

test('draft and inline reference offsets survive serialization', () => {
  const { board, id } = addThread(emptyBoard('p'), { x: 0, y: 0 })
  const draft = { text: 'see CV', refs: [{ id: 'cv', kind: 'card' as const, offset: 4, title: 'CV' }] }
  const saved = patchThreadProps(board, id, (tp) => ({ ...tp, draft, queue: [{ ...draft, id: 'item' }] }))
  const loaded = normalizeBoard(JSON.parse(JSON.stringify(saved)), 'p')
  const tp = threadPropsOf(cardOf(loaded, id))
  assert.deepEqual(tp.draft, draft)
  assert.deepEqual(tp.queue, [{ ...draft, id: 'item' }])
})

test('explicit skills reach agent turns, steers and queued follow-ups without expanding the visible request', async t => {
  const { runner, id, sent, steers, props, complete } = setup()
  t.after(() => runner.dispose())
  const path = '/repo with spaces/.agents/skills/check/SKILL.md'
  runner.send('p', id, '/check now', undefined, undefined, path)
  await tick()
  assert.ok(sent[0].includes(path))
  assert.equal(props().messages[0].text, '/check now')
  await runner.steer('p', id, props().messages[1].id, '/check again', undefined, path)
  assert.ok(steers[0].includes(path))
  runner.send('p', id, '/skill check later', undefined, undefined, path)
  complete('1')
  await tick()
  assert.ok(sent[1].includes(path))
  assert.equal(props().messages[2].text, '/skill check later')
})
