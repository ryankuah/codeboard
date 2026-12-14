// Scripted stand-in for the agent runtimes (Codex, Claude Code, Antigravity ACP),
// used by desktop tests and `CODEBOARD_AGENT=fake npm start`.
// Emits full structured TraceItems (reasoning, plan, tools, fileChange, approval/question requests,
// notices, streaming text, usage), supports MCP tools, native forks, and NDJSON log replay!
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { createThreadLogger } = require('../electron/agents/runtime-utils.cjs')

const FAKE_MODELS = {
  codex: [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', isDefault: true },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra' },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
  ],
  claude: [
    { id: 'opus', name: 'Opus 5.5', isDefault: true },
    { id: 'sonnet', name: 'Sonnet 5.5' },
    { id: 'haiku', name: 'Haiku 5.5' },
  ],
  antigravity: [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', isDefault: true },
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
  ],
}

const META = {
  codex: {
    label: 'Codex',
    command: 'codex',
    version: '0.172.0',
    capabilities: { nativeFork: true, midTurnSteer: true, fullModelCatalog: true },
  },
  claude: {
    label: 'Claude Code',
    command: 'claude',
    version: '2.1.332',
    capabilities: { nativeFork: true, midTurnSteer: true, fullModelCatalog: true },
  },
  antigravity: {
    label: 'Antigravity',
    command: 'agy',
    version: '1.5.22',
    capabilities: { nativeFork: false, midTurnSteer: true, fullModelCatalog: true },
  },
}

const providers = Object.entries(FAKE_MODELS).map(([id, modelOptions]) => ({
  id,
  label: META[id].label,
  command: META[id].command,
  version: META[id].version,
  installed: true,
  signedIn: true,
  statusKey: 'ready',
  statusDetail: id === 'antigravity' ? 'Ready · mid-turn steering' : 'Authenticated',
  capabilities: META[id].capabilities,
  live: true,
  defaultModel: modelOptions[0].id,
  models: modelOptions.map((model) => model.id),
  modelOptions,
}))

/** Parse recorded NDJSON trace log into replayable events. */
function parseNdjsonLog(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return []
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean)
  const out = []
  for (const line of lines) {
    try {
      const rec = JSON.parse(line)
      if (rec && typeof rec === 'object') out.push(rec)
    } catch {
      /* ignore malformed line */
    }
  }
  return out
}

function createFakeRunner({ getMcpConfig, emitAgentEvent } = {}) {
  const RUN_MS = Number(process.env.CODEBOARD_AGENT_RUN_MS || 200)
  const threads = new Map()
  const setups = []
  const forks = []
  const pendingRequests = new Map() // requestId -> { resolve, threadId }
  let lastConnection = null
  const scripted = process.env.CODEBOARD_FAKE_SCRIPT ? require(process.env.CODEBOARD_FAKE_SCRIPT) : undefined

  async function callMcpTool(ctx, name, args = {}) {
    const cfg = getMcpConfig?.(ctx)
    if (!cfg?.url) throw new Error('MCP server is not running')
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: crypto.randomUUID(),
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    })
    const data = await res.json()
    if (data.error) throw new Error(data.error.message || 'MCP error')
    const text = data.result?.content?.find((c) => c.type === 'text')?.text || ''
    if (data.result?.isError) throw new Error(text || 'MCP tool error')
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }

  async function runMcpBrowserFlow(ctx, msg) {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    const listed = await callMcpTool(ctx, 'browser_list', {})
    const first = listed.browsers?.[0]
    if (!first) return 'No browser cards are open on the board.'
    const before = await callMcpTool(ctx, 'browser_snapshot', { artifactId: first.artifactId })
    if (/type\s+"([^"]+)"\s+into\s+([^\s,]+)/i.test(msg)) {
      const [, text, selector] = /type\s+"([^"]+)"\s+into\s+([^\s,]+)/i.exec(msg)
      await callMcpTool(ctx, 'browser_act', { artifactId: first.artifactId, action: 'type', selector, text })
      await wait(160)
    }
    if (/click\s+"([^"]+)"/i.test(msg)) {
      const [, label] = /click\s+"([^"]+)"/i.exec(msg)
      await callMcpTool(ctx, 'browser_act', { artifactId: first.artifactId, action: 'click', text: label })
      await wait(240)
    }
    let opened = null
    if (/open mobile/i.test(msg)) {
      opened = await callMcpTool(ctx, 'browser_open', {
        url: first.url,
        title: `${first.title || 'App'} (Mobile)`,
        viewportPreset: 'mobile',
      })
      await wait(260)
    }
    const after = await callMcpTool(ctx, 'browser_snapshot', { artifactId: first.artifactId })
    const summary = [
      `Driven via Codeboard MCP on **${after.title || first.artifactId}** (\`${after.url}\`).`,
      `- Interactive elements found: **${before.elements?.length ?? 0}**`,
      `- Console errors seen: **${after.consoleErrors?.length ?? 0}**`,
      ...(opened ? [`- Opened mobile card **${opened.artifactId}** beside it.`] : []),
      `- Latest page text: ${String(after.text || '').replace(/\s+/g, ' ').slice(0, 140)}`,
    ]
    return summary.join('\n')
  }

  function finishTurn(th, runId, reply, provider, model, changedFiles = [], usage) {
    if (th.activeRunId !== runId) return
    const msgId = `fake-msg-${th.id}-${th.runs}`
    const turnId = `fake-turn-${th.id}-${th.runs}`
    if (!th.sessionId) th.sessionId = `fake-session-${th.id}`
    th.messages.push({ role: 'assistant', runId, text: reply })
    th.activeRunId = null
    th.status = 'completed'
    const finishedAt = Date.now()
    emitAgentEvent?.({
      type: 'completed',
      threadId: th.id,
      runId,
      text: reply,
      sessionId: th.sessionId,
      provider,
      model,
      providerMessageId: msgId,
      providerTurnId: turnId,
      changedFiles,
      usage: usage || { inputTokens: 1240, outputTokens: 210, cachedInputTokens: 640 },
      finishedAt,
    })
  }

  const queueRun = (th, message, connection, ctx) => {
    lastConnection = connection || null
    const provider = connection?.provider || 'codex'
    const model = connection?.model || FAKE_MODELS[provider]?.[0]?.id || 'gpt-6.2-sol'
    const ordinal = ++th.runs
    const runId = `run:thread:${th.id}:ordinal:${ordinal}`
    th.latestRunId = runId
    th.activeRunId = runId
    th.status = 'running'
    th.messages.push({ role: 'user', runId, text: message })

    const logger = createThreadLogger(ctx.codebasePath, ctx.threadId || th.id, provider)
    logger.write('out', { message, provider, model })

    const emitItem = (item, mode = 'upsert') => {
      if (th.activeRunId !== runId) return
      logger.write('in', { type: 'item', item, mode })
      emitAgentEvent?.({ type: 'item', threadId: th.id, runId, item, mode })
    }

    const custom = scripted?.(message)
    const parsed = parseCleanPrompt(message)
    const userMsg = custom ? custom.msg ?? parsed.userText : parsed.userText
    const delay = custom?.delay ?? (/slowly/i.test(userMsg) ? RUN_MS * 6 : RUN_MS)
    const hasMcp = Boolean(getMcpConfig?.(ctx)?.url)

    const execute = async () => {
      if (th.activeRunId !== runId) return

      // Optional recorded NDJSON log replay mode
      const replayPath = process.env.CODEBOARD_FAKE_REPLAY
      if (replayPath && fs.existsSync(replayPath)) {
        const records = parseNdjsonLog(replayPath)
        let lastText = ''
        for (const rec of records) {
          if (th.activeRunId !== runId) return
          if (rec.dir === 'in' && rec.payload?.type === 'item' && rec.payload.item) {
            emitItem(rec.payload.item, rec.payload.mode || 'upsert')
            if (rec.payload.item.kind === 'text' && rec.payload.item.text) lastText = rec.payload.item.text
          }
          await new Promise((r) => setTimeout(r, 10))
        }
        finishTurn(th, runId, lastText || 'Replayed trace.', provider, model)
        return
      }

      if (custom?.raw || custom?.reply) {
        finishTurn(th, runId, custom.raw ?? custom.reply, provider, model)
        return
      }
      // Scripted turns that play out step by step (demo recordings): trace items, streamed text, file edits, MCP calls.
      if (typeof custom?.run === 'function') {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const api = {
          ctx,
          refs: parsed.refs,
          message: userMsg,
          sleep,
          alive: () => th.activeRunId === runId,
          emit: emitItem,
          /** Stream text into an item (id) word by word, then mark it done. */
          async stream(id, text, { wordsPerTick = 2, tickMs = 45, kind = 'text', title } = {}) {
            const words = text.split(/(\s+)/)
            let sent = ''
            for (let i = 0; i < words.length && th.activeRunId === runId; i += wordsPerTick * 2) {
              const chunk = words.slice(i, i + wordsPerTick * 2).join('')
              sent += chunk
              emitItem({ id, kind, ...(title ? { title } : {}), text: chunk, streaming: true }, 'append_text')
              await sleep(tickMs)
            }
            emitItem({ id, kind, ...(title ? { title } : {}), text, streaming: false })
            return sent
          },
          writeFile(rel, text) {
            const abs = path.join(ctx.codebasePath, rel)
            fs.mkdirSync(path.dirname(abs), { recursive: true })
            fs.writeFileSync(abs, text)
          },
          readFile(rel) {
            return fs.readFileSync(path.join(ctx.codebasePath, rel), 'utf8')
          },
          mcp: (name, args) => callMcpTool(ctx, name, args),
        }
        try {
          const final = await custom.run(api)
          finishTurn(th, runId, final ?? '', provider, model, custom.changedFiles || [])
        } catch (err) {
          finishTurn(th, runId, `Script error: ${err?.message || err}`, provider, model)
        }
        return
      }
      if (userMsg === 'test card deletion' && hasMcp) {
        try {
          const doc = await callMcpTool(ctx, 'card_create', { kind: 'doc', title: 'Temporary note', content: 'Keep this file.' })
          const widget = await callMcpTool(ctx, 'card_create', { kind: 'html', title: 'Temporary widget', content: '<p>Keep this widget.</p>' })
          for (const card of [doc, widget]) {
            const result = await callMcpTool(ctx, 'card_delete', { id: card.id })
            if (!result.deleted || result.id !== card.id) throw new Error('Unexpected deletion result')
          }
          const after = await callMcpTool(ctx, 'board_list')
          if (after.cards.some((c) => c.id === doc.id || c.id === widget.id)) throw new Error('Deleted card still present')
          const missing = await callMcpTool(ctx, 'card_delete', { id: doc.id }).catch((e) => e.message)
          if (!String(missing).includes('Card not found')) throw new Error('Missing id was not rejected')
          finishTurn(th, runId, JSON.stringify({ file: doc.path, widgetId: widget.id }), provider, model)
        } catch (err) {
          finishTurn(th, runId, `Delete test failed: ${err.message}`, provider, model)
        }
        return
      }
      if (/\bmcp\b/i.test(userMsg) && hasMcp) {
        try {
          const reply = await runMcpBrowserFlow(ctx, userMsg)
          finishTurn(th, runId, reply, provider, model)
        } catch (err) {
          finishTurn(th, runId, `MCP error: ${err.message}`, provider, model)
        }
        return
      }

      // Report extra MCP servers (agent-device pinned to a referenced simulator) so tests can see the wiring.
      for (const extra of getMcpConfig?.(ctx)?.extraServers || []) {
        const pin = extra.env?.AGENT_DEVICE_CONFIG ? (() => { try { return JSON.parse(fs.readFileSync(extra.env.AGENT_DEVICE_CONFIG, 'utf8')).devicePin } catch { return null } })() : null
        emitItem({ id: `mcp-server:${extra.name}`, kind: 'notice', noticeKind: 'info', title: `MCP server ${extra.name}`, detail: pin ? `${pin.platform} ${pin.udid || pin.serial}` : '' })
      }

      const marked = parsed.refs.filter((r) => r.markedPath)
      const refNote = parsed.refs.length
        ? `Using ${parsed.refs.length} referenced item(s) (${parsed.refs.map((r) => r.title || r.id).join(', ')}). ${
            marked.length ? `Looked at the marked copy ${marked.map((r) => path.basename(r.markedPath)).join(', ')}. ` : ''
          }`
        : ''

      // A reply with prose, a shell command and a table: blocks to drag into docs, terminals and sheets.
      if (/\bsetup steps\b/i.test(userMsg)) {
        const reply = [
          'Install once, then start the server.',
          '',
          '```bash',
          'echo drop-ok-$((6*7))',
          '```',
          '',
          '| Step | Minutes |',
          '| --- | --- |',
          '| Install | 3 |',
          '| Start | 1 |',
        ].join('\n')
        emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
        finishTurn(th, runId, reply, provider, model)
        return
      }

      // A reply with a screenshot: the picture is written into the project, and the reply shows it by path.
      if (/\bscreenshot\b/i.test(userMsg) && ctx.codebasePath) {
        const rel = 'screens/login.png'
        fs.mkdirSync(path.join(ctx.codebasePath, 'screens'), { recursive: true })
        fs.writeFileSync(path.join(ctx.codebasePath, rel), fakeScreenshotPng())
        const reply = `${refNote}## Login screen\n\n![Login screen](${rel})\n\nThe submit button overlaps the footer.`
        emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
        finishTurn(th, runId, reply, provider, model)
        return
      }
      const about = parsed.quote ? `About “${parsed.quote.slice(0, 40)}”: ` : ''

      // Interactive approval + tool trace test flow
      if (/\bapprove\b/i.test(userMsg)) {
        emitItem({ id: 'reason-1', kind: 'reasoning', title: 'Thinking', text: 'Checking whether to run the requested command.', streaming: false })
        const reqId = `req-${crypto.randomUUID().slice(0, 8)}`
        emitItem({
          id: `request:${reqId}`,
          kind: 'request',
          requestId: reqId,
          requestKind: 'approval',
          toolCategory: 'command',
          title: 'Approve command',
          command: 'npm test -- --watch=false',
          reason: 'Run test suite in workspace',
          options: [
            { id: 'accept', label: 'Approve', decision: 'accept' },
            { id: 'acceptForSession', label: 'Always allow', decision: 'acceptForSession' },
            { id: 'decline', label: 'Decline', decision: 'decline' },
          ],
          status: 'pending',
          at: Date.now(),
        })
        const resp = await new Promise((resolve) => pendingRequests.set(reqId, { resolve, threadId: th.id }))
        if (th.activeRunId !== runId) return
        if (resp?.decision === 'accept' || resp?.decision === 'acceptForSession') {
          emitItem({
            id: 'tool-cmd-1',
            kind: 'tool',
            category: 'command',
            name: 'npm test',
            title: 'npm test -- --watch=false',
            input: 'npm test -- --watch=false',
            output: 'PASS 12/12 tests passed in 0.4s',
            exitCode: 0,
            status: 'completed',
            at: Date.now(),
          })
          const reply = 'Command approved and executed cleanly (12/12 tests passed).'
          emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
          finishTurn(th, runId, reply, provider, model)
        } else {
          const reply = 'Command was declined by the user.'
          emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
          finishTurn(th, runId, reply, provider, model)
        }
        return
      }

      if (userMsg === 'test inline embed') {
        const reply = '```widget\n<codeboard-card key="inline" kind="doc" style="height:170px">Inline notes</codeboard-card>\n```'
        emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
        finishTurn(th, runId, reply, provider, model)
        return
      }

      if (userMsg === 'test inline selection') {
        const reply = '```widget\n<p>Choose the inline passage here</p>\n```'
        emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
        finishTurn(th, runId, reply, provider, model)
        return
      }

      if (userMsg.startsWith('Check wrapping https://example.com/')) {
        const url = userMsg.slice('Check wrapping '.length)
        const reply = [
          '| Company | Role | Salary |', '| --- | --- | --- |', '| ' + url + ' | Developer | $95k |',
          '', '```js', 'const url = "' + url + '"', '```', '', 'Read [' + url + '](' + url + ')',
          '', 'More text.\n\n'.repeat(60),
        ].join('\n')
        emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
        finishTurn(th, runId, reply, provider, model)
        return
      }

      if (userMsg === 'stream long reply') {
        let text = ''
        for (let i = 1; i <= 10; i++) {
          if (th.activeRunId !== runId) return
          const delta = ('Paragraph ' + i + '. This is streamed text.\n\n').repeat(8)
          text += delta
          emitItem({ id: 'text-main', kind: 'text', text: delta, streaming: true }, 'append_text')
          await new Promise((r) => setTimeout(r, 120))
        }
        finishTurn(th, runId, text, provider, model)
        return
      }

      // Repeated MCP calls from mixed providers, interrupted by a web search and a user question.
      if (userMsg === 'ask question with tools') {
        emitItem({ id: 'plan', kind: 'plan', tasks: [{ id: 'browse', text: 'Review pages', status: 'running' }] })
        for (let i = 0; i < 24; i++) {
          if (i === 6) emitItem({ id: 'search', kind: 'tool', category: 'web', name: 'Search pages', status: 'completed' })
          emitItem({
            id: 'call-' + i, kind: 'tool', category: 'mcp',
            name: ['aria.snapshot', 'aria.read_page', 'mcp__aria__navigate'][i % 3],
            input: JSON.stringify({ tab: i + 1 }), output: 'Result from tab ' + (i + 1),
            status: i === 7 ? 'failed' : 'completed',
          })
        }
        emitItem({ id: 'text-main', kind: 'text', text: 'I checked the pages.', streaming: true })
      }

      // Interactive user question test flow
      if (/\bask question\b/i.test(userMsg)) {
        const reqId = `req-${crypto.randomUUID().slice(0, 8)}`
        emitItem({
          id: `request:${reqId}`,
          kind: 'request',
          requestId: reqId,
          requestKind: 'question',
          title: 'Target framework',
          detail: 'Which styling system should we use?',
          questions: [
            {
              id: 'q1',
              header: 'Styling',
              question: 'Which styling system should we use?',
              options: [
                { label: 'Plain CSS', description: 'Use existing CSS custom properties' },
                { label: 'Tailwind', description: 'Utility classes' },
              ],
              allowCustomAnswer: true,
            },
          ],
          status: 'pending',
          at: Date.now(),
        })
        const resp = await new Promise((resolve) => pendingRequests.set(reqId, { resolve, threadId: th.id }))
        if (th.activeRunId !== runId) return
        const chosen = resp?.answers?.q1 || 'Plain CSS'
        const reply = `Got it — proceeding with **${Array.isArray(chosen) ? chosen.join(', ') : chosen}**.`
        emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
        finishTurn(th, runId, reply, provider, model)
        return
      }

      // Full trace demo flow (thinking + plan + read + edit/diff + command + compaction notice)
      if (/\btrace\b|\binspect\b/i.test(userMsg)) {
        emitItem({ id: 'reason-1', kind: 'reasoning', title: 'Thinking', text: 'Inspecting `src/plop.ts` to plan the landing ring adjustment.', streaming: false })
        emitItem({
          id: 'plan-1',
          kind: 'plan',
          title: 'Tasks',
          tasks: [
            { id: 't1', text: 'Read throw arc physics', status: 'completed' },
            { id: 't2', text: 'Add landing ring indicator', status: 'running' },
            { id: 't3', text: 'Verify unit tests', status: 'pending' },
          ],
          at: Date.now(),
        })
        emitItem({
          id: 'tool-read-1',
          kind: 'tool',
          category: 'read',
          name: 'Read',
          title: 'Read src/plop.ts',
          filePath: 'src/plop.ts',
          input: 'src/plop.ts',
          output: 'export function arcLanding(v: number) { return v * 0.85 }',
          status: 'completed',
          at: Date.now(),
        })
        emitItem({
          id: 'fc-1',
          kind: 'fileChange',
          path: 'src/plop.ts',
          operation: 'edit',
          patch: '--- a/src/plop.ts\n+++ b/src/plop.ts\n@@ -1,2 +1,3 @@\n export function arcLanding(v: number) {\n+  drawLandingRing(v * 0.85)\n   return v * 0.85\n }',
          additions: 1,
          deletions: 0,
          status: 'completed',
          at: Date.now(),
        })
        emitItem({
          id: 'plan-1',
          kind: 'plan',
          title: 'Tasks',
          tasks: [
            { id: 't1', text: 'Read throw arc physics', status: 'completed' },
            { id: 't2', text: 'Add landing ring indicator', status: 'completed' },
            { id: 't3', text: 'Verify unit tests', status: 'completed' },
          ],
          at: Date.now(),
        })
        const reply = 'Added the landing ring indicator in src/plop.ts:2 and verified all checks.'
        emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
        finishTurn(th, runId, reply, provider, model, ['src/plop.ts'])
        return
      }

      // Delegates a review to a task thread (delegate_task), and checks a file with a native subagent (grouped steps).
      if (/\bdelegate\b/i.test(userMsg) && hasMcp) {
        const caps = await callMcpTool(ctx, 'orchestrator_capabilities', {})
        emitItem({ id: 'tool:sub-1', kind: 'tool', category: 'subagent', name: 'Task', title: 'Check the config', input: 'Look at the config file.', status: 'running', at: Date.now() })
        emitItem({ id: 'tool:sub-1-read', kind: 'tool', category: 'read', name: 'Read', title: 'Read config.json', status: 'completed', parentId: 'tool:sub-1', at: Date.now() })
        emitItem({ id: 'tool:sub-1', kind: 'tool', category: 'subagent', name: 'Task', status: 'completed', output: 'Config is fine.' })
        const task = await callMcpTool(ctx, 'delegate_task', { task: 'Review the toss physics for bugs', title: 'Review toss physics' })
        const reply = `Delegated [${task.title}](${task.link}) (${caps.providers.length} provider(s) available). ${task.next}`
        emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
        finishTurn(th, runId, reply, provider, model)
        return
      }
      // Woken by a finished task.
      if (/^Task \[.+\]\(codeboard:\/\/card\/.+\) finished\./.test(userMsg)) {
        const reply = 'The review came back clean; nothing to change.'
        emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
        finishTurn(th, runId, reply, provider, model)
        return
      }

      if (WANTS_TERMINAL.test(userMsg) && hasMcp) {
        // Runs it in a terminal card on the board (not in the background) and links the card in the reply.
        const term = await callMcpTool(ctx, 'terminal_open', {
          title: 'Dev server',
          command: 'echo fake-dev-server-$((40+2)) ready',
          waitSeconds: 10,
          placement: 'board',
        })
        const reply = `Started the [Dev server](${term.link}) in a terminal on the board; it printed \`${/fake-dev-server-\d+/.exec(term.output || '')?.[0] || 'nothing yet'}\`.`
        emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
        finishTurn(th, runId, reply, provider, model)
        return
      }

      if (WANTS_HTML.test(userMsg) && hasMcp) {
        const htmlBody = fakeScriptRunnerHtml()
        const created = await callMcpTool(ctx, 'card_create', {
          kind: 'html',
          title: 'Script Runner',
          content: htmlBody,
        })
        const reply = `${refNote}Built an interactive **Script Runner** subcard (\`${created.id}\`).`
        emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
        finishTurn(th, runId, reply, provider, model)
        return
      }

      if (WANTS_DOC.test(userMsg) && hasMcp) {
        const refDoc = parsed.refs.find((r) => r.kind === 'doc')
        if (refDoc && CHANGE.test(userMsg)) {
          const existing = await callMcpTool(ctx, 'card_read', { id: refDoc.id })
          const updatedContent = `${existing.content || ''}\n\n## ${topicOf(userMsg)}\n\nCovers ${userMsg.replace(/[?.!]+$/, '').toLowerCase()}.`
          await callMcpTool(ctx, 'card_update', { id: refDoc.id, content: updatedContent })
          const reply = `${about}${refNote}Updated **${refDoc.title || refDoc.id}** with a section on ${topicOf(userMsg).toLowerCase()}.`
          emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
          finishTurn(th, runId, reply, provider, model)
          return
        }
        const title = `${topicOf(userMsg)} plan`
        const md = `# ${title}\n\n## Goals\n\n- **Easier aim.** Show where it will land.\n- **Feel good.** A satisfying plop.\n\n## Steps\n\n1. Draw a landing ring.\n2. Tune the throw arc.`
        const created = await callMcpTool(ctx, 'card_create', {
          kind: 'doc',
          title,
          content: md,
        })
        const reply = `${refNote}Here's a plan to work from (created subcard **${created.title || title}**).`
        emitItem({ id: 'text-main', kind: 'text', text: reply, streaming: false })
        finishTurn(th, runId, reply, provider, model)
        return
      }

      const reply = fakePlainReply(parsed, userMsg, about, refNote, th.forkedFrom)
      emitItem({ id: 'reason-1', kind: 'reasoning', title: 'Thinking', text: `Considering "${userMsg.slice(0, 60)}"…`, streaming: false })
      const mid = Math.max(1, Math.floor(reply.length / 2))
      emitItem({ id: 'text-main', kind: 'text', text: reply.slice(0, mid), streaming: true }, 'append_text')
      setTimeout(() => {
        if (th.activeRunId !== runId) return
        emitItem({ id: 'text-main', kind: 'text', text: reply.slice(mid), streaming: false }, 'append_text')
        finishTurn(th, runId, reply, provider, model)
      }, Math.max(30, Math.floor(delay / 2)))
    }

    th.timer = setTimeout(() => {
      void execute().catch((err) => {
        finishTurn(th, runId, `Error: ${err.message}`, provider, model)
      })
    }, Math.max(35, Math.floor(delay / 2)))

    return { threadId: th.id, runId }
  }

  return {
    async handle(op, args = {}) {
      if (op === 'detect' || op === 'probe') return { ok: true, value: { mode: 'fake', providers, lastConnection, setups, forks } }
      if (op === 'connect') {
        setups.push(args.connection.provider)
        return { ok: true, value: providers.find((p) => p.id === args.connection.provider) }
      }
      if (op === 'cancelConnect') return { ok: true }
      if (op === 'respondRequest') {
        const req = pendingRequests.get(String(args.requestId || ''))
        if (req) {
          pendingRequests.delete(String(args.requestId || ''))
          req.resolve(args)
          return { ok: true, value: true }
        }
        return { ok: true, value: false }
      }
      if (op === 'fork') {
        const sessionId = 'fake-fork-' + crypto.randomUUID().slice(0, 8)
        forks.push({
          provider: args.provider || args.connection?.provider || 'codex',
          parentSessionId: args.sessionId,
          upToMessageId: args.upToMessageId,
          lastTurnId: args.lastTurnId,
          sessionId,
        })
        return { ok: true, value: { sessionId, provider: args.provider || args.connection?.provider || 'codex' } }
      }
      if (op === 'start' || op === 'send') {
        const id = op === 'send' ? String(args.thread) : 'th-' + crypto.randomUUID().slice(0, 8)
        const existing = threads.get(id)
        const th = existing ?? {
          id,
          runs: Number(args.runs || 0),
          messages: [],
          status: 'running',
          activeRunId: null,
          latestRunId: null,
          sessionId: typeof args.sessionId === 'string' ? args.sessionId : '',
          forkedFrom: typeof args.sessionId === 'string' && args.sessionId.startsWith('fake-fork-') ? args.sessionId : '',
        }
        threads.set(id, th)
        // The device the thread drives sticks to the thread, like the real bridge.
        if (args.device !== undefined) th.device = args.device || null
        const ctx = {
          projectId: String(args.projectId || ''),
          threadId: String(args.cardThreadId || ''),
          codebasePath: String(args.planDir || ''),
          device: th.device || null,
        }
        return { ok: true, value: queueRun(th, String(args.message || ''), args.connection, ctx) }
      }
      if (op === 'steer') {
        const th = threads.get(args.thread)
        if (!th || th.activeRunId !== args.runId) return { ok: false, error: 'Turn ended' }
        th.messages.push({ role: 'user', runId: args.runId, text: args.message })
        return { ok: true }
      }
      if (op === 'cancel') {
        const th = threads.get(args.thread)
        if (th && (!args.runId || args.runId === th.activeRunId)) {
          clearTimeout(th.timer)
          // A stopped run's open approval or question is answered as cancelled, like the real runtimes do.
          for (const [reqId, req] of pendingRequests) {
            if (req.threadId !== th.id) continue
            pendingRequests.delete(reqId)
            req.resolve({ decision: 'cancel', cancelled: true })
          }
          const prevRun = th.activeRunId
          th.activeRunId = null
          th.status = 'interrupted'
          emitAgentEvent?.({ type: 'cancelled', threadId: th.id, runId: prevRun || undefined })
        }
        return { ok: true, value: true }
      }
      if (op === 'show') {
        const th = threads.get(String(args.thread))
        if (!th) return { ok: false, error: 'Unknown thread ' + args.thread }
        return {
          ok: true,
          value: {
            thread: {
              threadId: th.id,
              status: th.status,
              latestRunId: th.latestRunId,
              activeRunId: th.activeRunId,
              runCount: th.runs,
              sessionId: th.sessionId || 'fake-session-' + th.id,
            },
            messages: th.messages.slice(-(args.messages || 12)),
          },
        }
      }
      return { ok: false, error: 'Unknown operation ' + op }
    },
    close() {
      for (const thread of threads.values()) clearTimeout(thread.timer)
      for (const [, req] of pendingRequests) req.resolve({ decision: 'cancel', cancelled: true })
      pendingRequests.clear()
    },
  }
}

// ─── Prompt parsing & Fixtures ───────────────────────────────────────────────

/** A 320×200 PNG: a light page with a dark "Submit" bar, made without image libraries. */
function fakeScreenshotPng() {
  const zlib = require('node:zlib')
  const W = 320
  const H = 200
  const raw = Buffer.alloc((W * 4 + 1) * H)
  for (let y = 0; y < H; y++) {
    raw[y * (W * 4 + 1)] = 0
    for (let x = 0; x < W; x++) {
      const button = x >= 100 && x < 220 && y >= 140 && y < 176
      const o = y * (W * 4 + 1) + 1 + x * 4
      raw[o] = button ? 40 : 232
      raw[o + 1] = button ? 44 : 232
      raw[o + 2] = button ? 52 : 236
      raw[o + 3] = 255
    }
  }
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf) => {
    let c = 0xffffffff
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc(body))
    return Buffer.concat([len, body, sum])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(W, 0)
  ihdr.writeUInt32BE(H, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function parseCleanPrompt(raw) {
  let text = String(raw || '')
  const refs = []
  text = text.replace(/<codeboard_context[^>]*>([\s\S]*?)<\/codeboard_context>/g, (_m, inner) => {
    const re = /<context\s+kind="([^"]+)"\s+id="([^"]+)">([\s\S]*?)<\/context>/g
    let hit
    while ((hit = re.exec(inner))) {
      const titleMatch = /^title:\s*(.+)$/m.exec(hit[3])
      const markedMatch = /^markedPath:\s*(.+)$/m.exec(hit[3])
      const pathMatch = /^path:\s*(.+)$/m.exec(hit[3])
      refs.push({
        kind: hit[1],
        id: hit[2],
        title: titleMatch ? titleMatch[1].trim() : hit[2],
        ...(markedMatch ? { markedPath: markedMatch[1].trim() } : {}),
        ...(pathMatch ? { path: pathMatch[1].trim() } : {}),
      })
    }
    return ''
  })
  let legacyConvo = ''
  text = text.replace(/<previous_conversation>([\s\S]*?)<\/previous_conversation>/g, (_m, inner) => {
    legacyConvo = inner.trim()
    return ''
  })
  let quote = ''
  text = text.replace(/Quoted passage:\n((?:>.*\n?)+)/, (_m, lines) => {
    quote = lines.replace(/^>\s?/gm, '').trim()
    return ''
  })
  return { userText: text.trim(), refs, quote, legacyConvo }
}

const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '')
const topicOf = (msg) =>
  cap(
    msg
      .replace(/[?.!]+$/, '')
      .replace(/^(write|make|draft|add|also|and)\s+(a|an|the)?\s*(section on|plan for|doc on|document on)?\s*/i, '')
      .replace(/^(the|a|an)\s+/i, '')
      .replace(/,?\s*slowly$/i, '')
      .trim(),
  ).slice(0, 60) || 'More'

const WANTS_TERMINAL = /\b(dev server|in a terminal)\b/i
const WANTS_DOC = /\b(plan|document|doc|write[- ]?up|report)\b/i
const WANTS_HTML = /\b(html|button|script|editor|widget|map editor|cms)\b/i
const CHANGE = /^(add|change|update|remove|rewrite|expand)\b/i

function fakeScriptRunnerHtml() {
  return `<div style="display:flex;flex-direction:column;gap:10px;padding:12px;background:var(--card);border:1px solid var(--border);border-radius:var(--radius)">
  <strong style="font-size:14px">Script Runner</strong>
  <button id="run-btn" type="button" style="padding:6px 12px;background:var(--primary);color:var(--primary-foreground);border:0;border-radius:6px;cursor:pointer">Run Hello Script</button>
  <pre id="out" style="margin:0;padding:8px;background:var(--code-background);border-radius:6px;font-family:var(--font-mono);font-size:12px">Idle</pre>
</div>
<script>
  window.codeboard?.setStatus?.({ label: 'Ready', tone: 'neutral' });
  window.codeboard?.setContext({ tool: 'Script Runner', status: 'ready' });
  document.getElementById('run-btn').addEventListener('click', async () => {
    const out = document.getElementById('out');
    out.textContent = 'Running...';
    try {
      const res = await window.codeboard.exec('echo', ['hello-from-codeboard']);
      out.textContent = (res.stdout || '').trim();
      await window.codeboard.state.set({ lastRun: out.textContent });
      window.codeboard.setStatus?.({ label: 'OK', tone: 'ok' });
      window.codeboard.setContext({ tool: 'Script Runner', lastRun: out.textContent });
    } catch (e) {
      out.textContent = 'Error: ' + e.message;
      window.codeboard.setStatus?.({ label: 'Error', tone: 'error' });
    }
  });
</script>`
}

function fakePlainReply(parsed, msg, about, refNote, forkedFrom) {
  const lead = forkedFrom
    ? 'Continuing from native forked session. '
    : parsed.legacyConvo
      ? `Continuing from ${parsed.legacyConvo.split(/\n\n(?=User:)/).length} earlier asks. `
      : ''
  if (/\boutline\b/i.test(msg)) {
    return `${lead}Here's an outline.

## Aim

Show where it will land.

- Draw a landing ring.
- Tune the arc.

## Feel

A satisfying plop.`
  }
  return `${lead}${refNote}${about}A fake reply to "${msg}".

- **Show a landing ring.** Draw where the throw will land.
- **Smallest change first.** Try one thing, then playtest.

It's handled in src/plop.ts:30.`
}

module.exports = { createFakeRunner, parseNdjsonLog }
