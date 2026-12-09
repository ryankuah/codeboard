// Scripted stand-in for the agent runtimes, used by desktop tests and `CODEBOARD_AGENT=fake npm start`.
// Uses per-thread Codeboard MCP tools (card_create, card_read, card_update, browser_*) and streams events.
const crypto = require('node:crypto')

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
}

const labels = { codex: 'Codex', claude: 'Claude Code' }
const providers = Object.entries(FAKE_MODELS).map(([id, modelOptions]) => ({
  id,
  label: labels[id],
  command: id,
  installed: true,
  live: true,
  defaultModel: modelOptions[0].id,
  models: modelOptions.map((model) => model.id),
  modelOptions,
}))

function createFakeRunner({ getMcpConfig, emitAgentEvent } = {}) {
  const RUN_MS = Number(process.env.CODEBOARD_AGENT_RUN_MS || 220)
  const threads = new Map()
  const setups = []
  const forks = []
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

  function finishTurn(th, runId, reply, provider, changedFiles = []) {
    if (th.activeRunId !== runId) return
    const msgId = `fake-msg-${th.id}-${th.runs}`
    const turnId = `fake-turn-${th.id}-${th.runs}`
    if (!th.sessionId) th.sessionId = `fake-session-${th.id}`
    th.messages.push({ role: 'assistant', runId, text: reply })
    th.activeRunId = null
    th.status = 'completed'
    emitAgentEvent?.({
      type: 'completed',
      threadId: th.id,
      runId,
      text: reply,
      sessionId: th.sessionId,
      provider,
      providerMessageId: msgId,
      providerTurnId: turnId,
      changedFiles,
    })
  }

  const queueRun = (th, message, connection, ctx) => {
    lastConnection = connection || null
    const provider = connection?.provider || 'codex'
    const ordinal = ++th.runs
    const runId = `run:thread:${th.id}:ordinal:${ordinal}`
    th.latestRunId = runId
    th.activeRunId = runId
    th.status = 'running'
    th.messages.push({ role: 'user', runId, text: message })

    const custom = scripted?.(message)
    const parsed = parseCleanPrompt(message)
    const userMsg = custom ? custom.msg ?? parsed.userText : parsed.userText
    const delay = custom?.delay ?? (/slowly/i.test(userMsg) ? RUN_MS * 6 : RUN_MS)
    const hasMcp = Boolean(getMcpConfig?.(ctx)?.url)

    const execute = async () => {
      if (th.activeRunId !== runId) return
      if (custom?.raw || custom?.reply) {
        finishTurn(th, runId, custom.raw ?? custom.reply, provider)
        return
      }
      if (/\bmcp\b/i.test(userMsg) && hasMcp) {
        try {
          const reply = await runMcpBrowserFlow(ctx, userMsg)
          finishTurn(th, runId, reply, provider)
        } catch (err) {
          finishTurn(th, runId, `MCP error: ${err.message}`, provider)
        }
        return
      }

      // If references were attached via <codeboard_context>, read the first referenced card via MCP when available.
      const refNote = parsed.refs.length
        ? `Using ${parsed.refs.length} referenced item(s) (${parsed.refs.map((r) => r.title || r.id).join(', ')}). `
        : ''
      const about = parsed.quote ? `About “${parsed.quote.slice(0, 40)}”: ` : ''

      // Check for HTML widget / script runner creation via MCP card_create.
      if (WANTS_HTML.test(userMsg) && hasMcp) {
        const htmlBody = fakeScriptRunnerHtml()
        const created = await callMcpTool(ctx, 'card_create', {
          kind: 'html',
          title: 'Script Runner',
          content: htmlBody,
        })
        const reply = `${refNote}Built an interactive **Script Runner** subcard (\`${created.id}\`).`
        emitAgentEvent?.({ type: 'delta', threadId: th.id, runId, delta: reply })
        finishTurn(th, runId, reply, provider)
        return
      }

      // Check for doc/plan creation or update via MCP.
      if (WANTS_DOC.test(userMsg) && hasMcp) {
        const refDoc = parsed.refs.find((r) => r.kind === 'doc')
        if (refDoc && CHANGE.test(userMsg)) {
          const existing = await callMcpTool(ctx, 'card_read', { id: refDoc.id })
          const updatedContent = `${existing.content || ''}\n\n## ${topicOf(userMsg)}\n\nCovers ${userMsg.replace(/[?.!]+$/, '').toLowerCase()}.`
          await callMcpTool(ctx, 'card_update', { id: refDoc.id, content: updatedContent })
          const reply = `${about}${refNote}Updated **${refDoc.title || refDoc.id}** with a section on ${topicOf(userMsg).toLowerCase()}.`
          emitAgentEvent?.({ type: 'delta', threadId: th.id, runId, delta: reply })
          finishTurn(th, runId, reply, provider)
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
        emitAgentEvent?.({ type: 'delta', threadId: th.id, runId, delta: reply })
        finishTurn(th, runId, reply, provider)
        return
      }

      const reply = fakePlainReply(parsed, userMsg, about, refNote, th.forkedFrom)
      // Emit streaming delta chunks before completion
      const mid = Math.max(1, Math.floor(reply.length / 2))
      emitAgentEvent?.({ type: 'delta', threadId: th.id, runId, delta: reply.slice(0, mid) })
      setTimeout(() => {
        if (th.activeRunId !== runId) return
        emitAgentEvent?.({ type: 'delta', threadId: th.id, runId, delta: reply.slice(mid) })
        finishTurn(th, runId, reply, provider)
      }, Math.max(30, Math.floor(delay / 2)))
    }

    th.timer = setTimeout(() => {
      void execute().catch((err) => {
        finishTurn(th, runId, `Error: ${err.message}`, provider)
      })
    }, Math.max(40, Math.floor(delay / 2)))

    return { threadId: th.id, runId }
  }

  return {
    async handle(op, args = {}) {
      if (op === 'detect') return { ok: true, value: { mode: 'fake', providers, lastConnection, setups, forks } }
      if (op === 'connect') {
        setups.push(args.connection.provider)
        return { ok: true, value: providers.find((p) => p.id === args.connection.provider) }
      }
      if (op === 'cancelConnect') return { ok: true }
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
        const ctx = {
          projectId: String(args.projectId || ''),
          threadId: String(args.cardThreadId || ''),
          codebasePath: String(args.planDir || ''),
        }
        return { ok: true, value: queueRun(th, String(args.message || ''), args.connection, ctx) }
      }
      if (op === 'cancel') {
        const th = threads.get(args.thread)
        if (th) {
          clearTimeout(th.timer)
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
    },
  }
}

// ─── Prompt parsing & Fixtures ───────────────────────────────────────────────

function parseCleanPrompt(raw) {
  let text = String(raw || '')
  const refs = []
  text = text.replace(/<codeboard_context[^>]*>([\s\S]*?)<\/codeboard_context>/g, (_m, inner) => {
    const re = /<context\s+kind="([^"]+)"\s+id="([^"]+)">([\s\S]*?)<\/context>/g
    let hit
    while ((hit = re.exec(inner))) {
      const titleMatch = /^title:\s*(.+)$/m.exec(hit[3])
      refs.push({ kind: hit[1], id: hit[2], title: titleMatch ? titleMatch[1].trim() : hit[2] })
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

const WANTS_DOC = /\b(plan|document|doc|write[- ]?up|report)\b/i
const WANTS_HTML = /\b(html|button|script|editor|widget|map editor|cms)\b/i
const CHANGE = /^(add|change|update|remove|rewrite|expand)\b/i

function fakeScriptRunnerHtml() {
  return `<script type="application/codeboard-manifest">
{
  "exec": [{ "command": "echo", "argsPrefix": ["hello-from-codeboard"] }],
  "hosts": [],
  "secrets": []
}
</script>
<div style="display:flex;flex-direction:column;gap:10px;padding:12px;background:var(--card);border:1px solid var(--border);border-radius:var(--radius)">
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
      window.codeboard.setStatus?.({ label: 'OK', tone: 'success' });
      window.codeboard.setContext({ tool: 'Script Runner', lastRun: out.textContent });
    } catch (e) {
      out.textContent = 'Error: ' + e.message;
      window.codeboard.setStatus?.({ label: 'Error', tone: 'danger' });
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

module.exports = { createFakeRunner }
