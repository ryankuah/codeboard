const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const {
  countPatchStats,
  createDeltaCoalescer,
  createThreadLogger,
  gteSemver,
  parseSemver,
  PINNED_VERSIONS,
  redactSensitive,
} = require('../electron/agents/runtime-utils.cjs')
const { parseAcpQuestionsFromElicitation } = require('../electron/agents/acp.cjs')
const { createFakeRunner, parseNdjsonLog } = require('./fake-agent.cjs')

test('runtime-utils: semver version gates, diff stats, redaction, coalescer, and NDJSON thread logs', async () => {
  assert.deepEqual(parseSemver('agy_acp_server_1.5.22'), { major: 1, minor: 5, patch: 22, raw: '1.5.22' })
  assert.equal(gteSemver('1.5.0', PINNED_VERSIONS.antigravitySteerMin), true)
  assert.equal(gteSemver('1.4.9', PINNED_VERSIONS.antigravitySteerMin), false)
  assert.equal(gteSemver('1.5.1', PINNED_VERSIONS.antigravityFullModelsMin), true)
  assert.equal(gteSemver('1.5.0', PINNED_VERSIONS.antigravityFullModelsMin), false)

  const stats = countPatchStats('--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,3 @@\n keep\n-old\n+new1\n+new2')
  assert.deepEqual(stats, { additions: 2, deletions: 1 })

  assert.equal(redactSensitive('Authorization: Bearer secretToken1234567890'), 'Authorization: Bearer [REDACTED]')
  assert.equal(redactSensitive('key=sk-proj123456789012345'), 'key=[REDACTED]')

  const flushed = []
  const coalescer = createDeltaCoalescer((k, entry) => flushed.push([k, entry.delta]), 20)
  coalescer.append('t1', 'hel')
  coalescer.append('t1', 'lo')
  coalescer.flushAll()
  assert.deepEqual(flushed, [['t1', 'hello']])
  coalescer.dispose()

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeboard-log-test-'))
  try {
    const logger = createThreadLogger(tmp, 'th-123', 'claude')
    assert.equal(logger.filePath, path.join(tmp, '.codeboard', 'logs', 'th-123.ndjson'))
    logger.write('in', { type: 'item', item: { id: 'x', kind: 'text', text: 'hi' } })
    await new Promise((r) => setTimeout(r, 40))
    const rows = parseNdjsonLog(logger.filePath)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].provider, 'claude')
    assert.equal(rows[0].payload.item.text, 'hi')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ACP elicitation parser sorts qN numerically and folds qN_other into allowCustomAnswer', () => {
  const qs = parseAcpQuestionsFromElicitation({
    properties: {
      q10: { title: 'Tenth?', enum: ['A', 'B'] },
      q2: { title: 'Second?', enum: ['Yes', 'No'] },
      q1: { title: 'First?', enum: ['One', 'Two'] },
      q1_other: { type: 'string' },
    },
  })
  assert.deepEqual(
    qs.map((q) => [q.id, q.question, q.allowCustomAnswer]),
    [
      ['q1', 'First?', true],
      ['q2', 'Second?', false],
      ['q10', 'Tenth?', false],
    ],
  )
})

test('fake-agent emits full trace items, handles approval respondRequest, native fork, and NDJSON replay', async () => {
  const events = []
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeboard-fake-test-'))
  const runner = createFakeRunner({
    emitAgentEvent: (ev) => events.push(ev),
  })
  try {
    const det = await runner.handle('detect')
    assert.deepEqual(det.value.providers.map((p) => p.id), ['codex', 'claude', 'antigravity'])

    // Full trace run
    const started = await runner.handle('start', {
      message: 'Please trace and inspect src/plop.ts',
      planDir: tmp,
      cardThreadId: 'th-trace',
      connection: { provider: 'claude', model: 'opus' },
    })
    assert.equal(started.ok, true)
    await new Promise((r) => setTimeout(r, 450))
    const kinds = new Set(events.filter((e) => e.type === 'item').map((e) => e.item.kind))
    assert.ok(kinds.has('reasoning'))
    assert.ok(kinds.has('plan'))
    assert.ok(kinds.has('tool'))
    assert.ok(kinds.has('fileChange'))
    assert.ok(kinds.has('text'))
    assert.ok(events.some((e) => e.type === 'completed' && e.usage?.outputTokens > 0))

    // Interactive approval request + respondRequest
    const beforeApproval = events.length
    await runner.handle('start', {
      message: 'Please approve running tests',
      planDir: tmp,
      cardThreadId: 'th-approve',
      connection: { provider: 'codex', model: 'gpt-6.2-sol' },
    })
    await new Promise((r) => setTimeout(r, 260))
    const reqEv = events.slice(beforeApproval).find((e) => e.type === 'item' && e.item.kind === 'request')
    assert.ok(reqEv, 'approval request should be emitted')
    await runner.handle('respondRequest', { requestId: reqEv.item.requestId, decision: 'accept' })
    await new Promise((r) => setTimeout(r, 100))
    assert.ok(events.slice(beforeApproval).some((e) => e.type === 'completed' && /approved and executed/i.test(e.text)))

    // Native fork op
    const forked = await runner.handle('fork', { provider: 'claude', sessionId: 'sess-1', upToMessageId: 'msg-1' })
    assert.equal(forked.ok, true)
    assert.match(forked.value.sessionId, /^fake-fork-/)

    // Replay recorded NDJSON log from the first turn
    const logPath = path.join(tmp, '.codeboard', 'logs', 'th-trace.ndjson')
    assert.equal(fs.existsSync(logPath), true)
    process.env.CODEBOARD_FAKE_REPLAY = logPath
    const beforeReplay = events.length
    await runner.handle('start', {
      message: 'replay me',
      planDir: tmp,
      cardThreadId: 'th-replay',
      connection: { provider: 'antigravity', model: 'gemini-4-neon' },
    })
    await new Promise((r) => setTimeout(r, 450))
    delete process.env.CODEBOARD_FAKE_REPLAY
    assert.ok(events.slice(beforeReplay).some((e) => e.type === 'item' && e.item.kind === 'fileChange'))
  } finally {
    delete process.env.CODEBOARD_FAKE_REPLAY
    runner.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('Codex MCP elicitation answers: accept with empty form, persistence choices, decline, url and required fields', () => {
  const { mcpElicitationResponse } = require('../electron/agents/codex.cjs')
  // The shape Codex sends before an MCP tool call (codex_approval_kind "mcp_tool_call").
  const toolCall = { mode: 'form', message: 'Allow the agent_device MCP server to run tool "open"?', requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'] } }
  assert.deepEqual(mcpElicitationResponse(toolCall, 'accept'), { action: 'accept', content: {} })
  assert.deepEqual(mcpElicitationResponse(toolCall, 'acceptForSession'), { action: 'accept', _meta: { persist: 'session' }, content: {} })
  assert.deepEqual(mcpElicitationResponse(toolCall, 'decline'), { action: 'decline' })
  // URL elicitations are never accepted here: cancel leaves no saved decision.
  assert.deepEqual(mcpElicitationResponse({ mode: 'url' }, 'accept'), { action: 'cancel' })
  // Enum choices pick the once / session option; an unanswerable required field cancels.
  const form = { mode: 'form', requestedSchema: { properties: { choice: { enum: ['allow_once', 'allow_for_session', 'deny'] } }, required: ['choice'] } }
  assert.deepEqual(mcpElicitationResponse(form, 'accept'), { action: 'accept', content: { choice: 'allow_once' } })
  assert.deepEqual(mcpElicitationResponse(form, 'acceptForSession'), { action: 'accept', _meta: { persist: 'session' }, content: { choice: 'allow_for_session' } })
  const required = { mode: 'form', requestedSchema: { properties: { reason: { type: 'string' } }, required: ['reason'] } }
  assert.deepEqual(mcpElicitationResponse(required, 'accept'), { action: 'cancel' })
})


test('Codex bridge enables questions, steers the matching turn and interrupts only that run', { timeout: 8000 }, async (t) => {
  const { createAgentBridge } = require('../electron/agent.cjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeboard-codex-turn-'))
  const command = path.join(dir, 'codex')
  const log = path.join(dir, 'requests')
  fs.writeFileSync(command, `#!${process.execPath}
    const send = (value) => console.log(JSON.stringify(value))
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      require('node:fs').appendFileSync(${JSON.stringify(log)}, line + '\\n')
      const { method, id } = JSON.parse(line)
      if (!method || id === undefined) return
      if (method === 'thread/start') return send({ id, result: { thread: { id: 'session' } } })
      if (method === 'turn/start') {
        send({ id, result: { turn: { id: 'turn' } } })
        return send({ id: 80, method: 'item/tool/requestUserInput', params: {
          threadId: 'session', turnId: 'turn', questions: [{ id: 'q', question: 'Which file?' }],
        } })
      }
      send({ id, result: {} })
    })
  `, { mode: 0o755 })
  const question = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  const bridge = createAgentBridge({ emitAgentEvent(ev) {
    if (ev.item?.requestKind === 'question') question.resolve(ev.item)
    if (ev.type === 'cancelled') stopped.resolve()
  } })
  t.after(() => { bridge.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const { value } = await bridge.handle('start', { planDir: dir, message: 'start', connection: { provider: 'codex', command } })
  const { requestId } = await question.promise
  const run = { thread: value.threadId, runId: value.runId }
  await bridge.handle('respondRequest', { requestId, answers: { q: 'Resume.pdf' } })
  assert.equal((await bridge.handle('steer', { ...run, runId: 'stale', message: 'late' })).ok, false)
  await bridge.handle('cancel', { ...run, runId: 'stale' })
  assert.equal((await bridge.handle('steer', { ...run, message: 'only summarize' })).ok, true)
  await bridge.handle('cancel', run)
  await stopped.promise
  const requests = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse)
  for (let i = 0; i < 50 && !requests().some((r) => r.method === 'turn/interrupt'); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const calls = requests()
  assert.equal(calls.find((r) => r.method === 'thread/start').params.config['features.default_mode_request_user_input'], true)
  assert.deepEqual(calls.find((r) => r.id === 80).result.answers.q.answers, ['Resume.pdf'])
  assert.deepEqual(calls.filter((r) => r.method === 'turn/steer').map((r) => r.params), [
    { threadId: 'session', expectedTurnId: 'turn', input: [{ type: 'text', text: 'only summarize' }] },
  ])
  assert.deepEqual(calls.find((r) => r.method === 'turn/interrupt').params, { threadId: 'session', turnId: 'turn' })
})
