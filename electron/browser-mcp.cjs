// Unified local Streamable HTTP MCP server exposing Codeboard board cards, threads,
// card creation/editing/deletion, and live browser cards to Claude Agent SDK & Codex app-server.
// Binds strictly to 127.0.0.1 with per-thread Bearer tokens (plus a default launch token).
const crypto = require('node:crypto')
const http = require('node:http')
const path = require('node:path')

const MAX_BODY_BYTES = 1024 * 1024

const MCP_INSTRUCTIONS =
  'You are working inside Codeboard, a canvas of cards. Use board_list, card_read, thread_read, card_create, card_update, card_delete, file_read, and browser_* tools when the user refers to board cards or asks to create or update documents or interactive HTML panels. ' +
  'Other threads can edit the same files concurrently. Re-read files before writing, preserve other changes, and verify your edits afterward. If edits conflict, reconcile them against the latest version. ' +
  'When the user asks for an app, tool or dashboard, create it with card_create placement "board" so it gets its own card next to this thread. ' +
  'Run dev servers, watchers, long builds or test runs, and anything the user should see or interact with, in a terminal card (terminal_open, then terminal_run / terminal_read) instead of in the background; quick one-off commands can stay in your own shell. ' +
  'Use a card result\'s "link" to point the user at a card in your reply with a Markdown link, e.g. [Dev server](codeboard://card/<id>). ' +
  'To hand work to another agent or model, use delegate_task (call orchestrator_capabilities first to see the providers and models); for work on your own provider and model, use your native subagent tool instead. ' +
  'Delegated tasks run on their own: completion wakes this thread with a message, so do not wait on them or poll task_status; carry on or end your turn. Cancel tasks you no longer need with task_cancel. ' +
  'If you are a delegated task yourself, do your task and do not delegate further unless your task says to.'

const PLACEMENT_SCHEMA = {
  type: 'string',
  enum: ['subcard', 'board'],
  description:
    '"subcard" (default) attaches the card to this thread and opens it in the thread\'s side panel. "board" puts it on the board as its own card, beside this thread (or beside `near`).',
}
const NEAR_SCHEMA = { type: 'string', description: 'With placement "board": a card id to place the new card beside (default: this thread).' }

const HTML_PANEL_API_DOC =
  'For kind="html", write a self-contained HTML snippet (HTML + <style> + <script>). It is saved to .codeboard/elements/<id>/index.html and runs in a sandboxed frame. ' +
  'Embed live, editable cards inside HTML with <codeboard-card kind="doc" key="notes" title="Notes">Initial text</codeboard-card> or <codeboard-card kind="thread" key="chat"></codeboard-card>. Keep keys stable across edits. Use <codeboard-card card-id="ID"></codeboard-card> for an existing non-HTML card (temporarily moves its single view into the widget). Set heights in CSS. ' +
  'Theme CSS vars: --background, --card, --foreground, --muted, --muted-foreground, --border, --primary, --primary-foreground, --accent, --destructive, --warning, --success, --info, --radius, --font-sans, --font-mono, --chart-1..--chart-6. ' +
  'window.codeboard (all async calls return Promises; widgets are always allowed, no prompts): ' +
  'exec(command, args[]) runs a program in the project folder with an argv array, no shell, and resolves {code, stdout, stderr, durationMs}; ' +
  'fs.list(relPath?) / fs.read(relPath) / fs.write(relPath, content) / fs.mkdir(relPath) / fs.delete(relPath) work inside the project folder; ' +
  'fetch(url, {method?, headers?, body?}) makes an http(s) request without CORS limits and resolves {ok, status, statusText, headers, text}; ' +
  'state.get() / state.set(value) persist JSON for this card; ' +
  'setContext(textOrObject) publishes what the widget currently shows, so agents can read it with card_read; ' +
  'setStatus({label, tone?: "neutral"|"ok"|"warn"|"error"}) shows a status pill on the card header (setStatus(null) clears it); ' +
  'askAgent(prompt?) opens the nearest thread above this card (or starts one) with the card referenced, and sends prompt if given. ' +
  'Example, a pull-request widget: ' +
  '<div id="prs">Loading…</div>\n<script>\nasync function load() {\n  const r = await codeboard.exec(\'gh\', [\'pr\', \'list\', \'--json\', \'number,title,author,url\'])\n  if (r.code !== 0) { codeboard.setStatus({ label: \'gh failed\', tone: \'error\' }); return }\n  const prs = JSON.parse(r.stdout)\n  document.getElementById(\'prs\').innerHTML = prs.map((p) => `<div><a href="${p.url}">#${p.number}</a> ${p.title} · ${p.author.login}</div>`).join(\'\') || \'No open PRs\'\n  codeboard.setStatus({ label: `${prs.length} open`, tone: prs.length ? \'warn\' : \'ok\' })\n  codeboard.setContext({ openPullRequests: prs.map((p) => ({ number: p.number, title: p.title })) })\n}\nload(); setInterval(load, 60000)\n</script>'

const TARGET_SCHEMA = {
  type: 'object',
  description: 'Which agent runs the task (default: the same as this thread). See orchestrator_capabilities.',
  properties: {
    provider: { type: 'string', enum: ['codex', 'claude', 'antigravity'] },
    model: { type: 'string', description: 'A model id from orchestrator_capabilities (default: that provider\'s default).' },
    options: {
      type: 'object',
      properties: { effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Thinking level.' } },
      additionalProperties: false,
    },
  },
  required: ['provider'],
  additionalProperties: false,
}

/** How long delegate_task with mode "wait" waits for the result before handing back. */
const WAIT_MS = 45_000

const TASK_TOOLS = [
  {
    name: 'orchestrator_capabilities',
    description: 'The agents delegate_task can use: providers with a connection, their models and options, which agent this thread runs on, and the rules for delegating.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'delegate_task',
    description:
      'Hand a task to a new thread card that another agent or model works on (for your own provider and model, use your native subagent tool instead). ' +
      'The new thread sees only `task`, so make it complete. It shows in this thread\'s side panel (or on the board with placement "board"); the result has its id and link. ' +
      'mode "async" (default) returns right away and completion wakes this thread with a message: do not wait on it or poll task_status. ' +
      'mode "wait" waits up to 45 seconds for the result, then hands back (and still wakes this thread when it ends).',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Full instructions for the task.' },
        title: { type: 'string', description: 'Short title for the task\'s thread card.' },
        target: TARGET_SCHEMA,
        isolation: { type: 'string', enum: ['shared', 'worktree'], description: '"shared" (default): works in the same project folder. "worktree" is not available yet.' },
        mode: { type: 'string', enum: ['async', 'wait'] },
        placement: PLACEMENT_SCHEMA,
        near: NEAR_SCHEMA,
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_status',
    description: 'A delegated task\'s status (running, completed, failed, cancelled) and summary. Only for when the user asks; completion already wakes this thread.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Task id (from delegate_task).' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'task_cancel',
    description: 'Stop a delegated task you no longer need. This thread is not woken for it.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Task id (from delegate_task).' } }, required: ['id'], additionalProperties: false },
  },
]

const TOOLS = [
  {
    name: 'board_list',
    description: 'List cards on the current Codeboard project board (id, kind, title, parentId).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'card_read',
    description:
      'Read a card on the board by id. File cards (docs, code, sheets, Word, PDF, slides) return the file\'s absolute path and its text; HTML elements return source + state + liveContext; browsers a snapshot + errors; terminals cwd/status/output; media the file path. Supports pagination via offset and limit for long content.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Card id from a user reference pointer or board_list.' },
        offset: { type: 'number', description: 'Character offset for paginated content reads (default 0).' },
        limit: { type: 'number', description: 'Max characters to return (default 8000, max 32000).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'thread_read',
    description: 'Read messages from another thread card on the board by id, with optional pagination.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Thread card id.' },
        offset: { type: 'number', description: 'Starting message index (default 0).' },
        limit: { type: 'number', description: 'Max messages to return (default 40).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'card_create',
    description:
      'Create a new document ("doc") or interactive HTML panel ("html") for the current thread. ' +
      'In a project with a folder, a doc is saved as a Markdown file in .codeboard/files/<title>.md and the result gives its path; later edits can go straight to that file with your own tools. ' +
      'placement "subcard" (default) attaches it to the thread and opens it in the thread\'s side panel; "board" gives it its own card on the board beside the thread (use it for apps, tools and dashboards). ' +
      'The result includes the card id and a "link" (codeboard://card/<id>) you can use in a Markdown link in your reply. ' +
      'To show a file you made (a spreadsheet, Word doc, slides, PDF, code…), pass `file` instead of kind and content: it opens as a card backed by that file, in the viewer for its format. ' +
      HTML_PANEL_API_DOC,
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['doc', 'html'], description: 'Card kind to create (not needed with file).' },
        title: { type: 'string', description: 'Concise card title.' },
        content: { type: 'string', description: 'Markdown for doc (HTML is converted to Markdown); complete HTML/CSS/JS snippet for html.' },
        file: { type: 'string', description: 'Open an existing file as the card instead: absolute, or relative to the project folder.' },
        placement: PLACEMENT_SCHEMA,
        near: NEAR_SCHEMA,
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'file_read',
    description:
      'Read any file as plain text: text and code as-is, .docx (via mammoth), .xlsx (one "## Sheet" section per sheet, tab-separated rows), .pdf (text per page) and .pptx (text per slide). ' +
      'Use it for file cards the user references instead of unzipping Office XML. Edit files with your own tools; the card on the board reloads when the file changes.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path, or a path relative to the project folder.' },
        offset: { type: 'number', description: 'Character offset into the extracted text (default 0).' },
        limit: { type: 'number', description: 'Max characters to return (default 20000, max 100000).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'card_update',
    description:
      'Update an existing doc or html card on the board in place. For a doc backed by a file this rewrites the file (Markdown) and a new title renames it; you can also edit that file directly. ' +
      'For html cards this writes .codeboard/elements/<id>/index.html.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Card id to update.' },
        title: { type: 'string', description: 'Optional updated title.' },
        content: { type: 'string', description: 'Complete updated content (Markdown for doc, HTML is converted; full HTML for html).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'card_delete',
    description:
      'Delete one card by id when the user asks to remove it. Backing files stay on disk. Ordinary subcards move up one level, locked subcards are removed, and running work on the deleted card stops.',
    annotations: { destructiveHint: true, readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1, description: 'Exact card id from board_list.' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_list',
    description: 'List live browser cards currently open on the active Codeboard canvas, with their artifactId, URL, title, error counts, and whether agent control is allowed.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'browser_snapshot',
    description:
      'Inspect a live browser card on Codeboard: returns its URL, title, interactive DOM elements (with CSS selectors and labels), visible page text, recent console/network errors, and screenshot path (plus PNG image when includeImage is true). Omit artifactId if only one browser card is open.',
    inputSchema: {
      type: 'object',
      properties: {
        artifactId: { type: 'string', description: 'Browser card artifactId from browser_list. Optional when only one browser card is open.' },
        includeImage: { type: 'boolean', description: 'Return the page screenshot as an inline PNG image block as well as saving it to disk. Defaults to false.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_act',
    description:
      'Drive a live browser card on Codeboard while the user watches. Supports navigate, reload, click (by CSS selector or visible button/link text), type (into a selector), press (Enter, Escape, Tab), and scroll.',
    inputSchema: {
      type: 'object',
      properties: {
        artifactId: { type: 'string', description: 'Browser card artifactId. Optional when only one browser card is open.' },
        action: { type: 'string', enum: ['navigate', 'reload', 'click', 'type', 'press', 'scroll'] },
        url: { type: 'string', description: 'Target http(s) URL for action="navigate".' },
        selector: { type: 'string', description: 'CSS selector for action="click" or action="type".' },
        text: { type: 'string', description: 'Text to type (for action="type") or visible button/link text to match (for action="click").' },
        key: { type: 'string', description: 'Key name for action="press", e.g. "Enter", "Escape", "Tab".' },
        deltaY: { type: 'number', description: 'Vertical pixels to scroll for action="scroll" (positive scrolls down).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_console',
    description: 'Read recent browser console warnings/errors and failed network requests from a live browser card.',
    inputSchema: {
      type: 'object',
      properties: {
        artifactId: { type: 'string', description: 'Browser card artifactId. Optional when only one browser card is open.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_open',
    description:
      'Open a new live browser card on the user’s Codeboard canvas (e.g. a localhost route, or a mobile viewport alongside desktop). It goes on the board beside this thread unless placement is "subcard".',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) URL to open (e.g. http://localhost:3000/settings).' },
        title: { type: 'string', description: 'Optional card title.' },
        viewportPreset: { type: 'string', enum: ['desktop', 'mobile'], description: 'Initial card width preset (default: desktop).' },
        placement: { ...PLACEMENT_SCHEMA, description: '"board" (default for browsers) or "subcard" (in this thread\'s side panel).' },
        near: NEAR_SCHEMA,
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'terminal_open',
    description:
      'Open a terminal card: a real interactive shell in the project folder that the user can watch and type into. Use it for dev servers, watchers, long builds or test runs, and anything the user should see. ' +
      'Optionally runs `command` right away. Returns the terminal id and link; then use terminal_run, terminal_read, terminal_write and terminal_interrupt with that id.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Card title, e.g. "Dev server" (default "Terminal").' },
        command: { type: 'string', description: 'A command to run as soon as the shell is ready.' },
        waitSeconds: { type: 'number', description: 'With command: how long to wait for it to finish before returning (default 5, max 120). A dev server keeps running; read it later.' },
        placement: PLACEMENT_SCHEMA,
        near: NEAR_SCHEMA,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'terminal_run',
    description:
      'Type a command into a terminal card and press Enter, as the user would; they see it run. Waits up to waitSeconds for it to finish, then returns its exit code (when it finished) and the output on screen. ' +
      'Fails if a command is still running there: interrupt it, or open another terminal. For a server or watcher, use a short wait and check on it with terminal_read.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Terminal card id (from terminal_open or board_list).' },
        command: { type: 'string', description: 'The shell command line.' },
        waitSeconds: { type: 'number', description: 'How long to wait for it to finish (default 30, max 120).' },
      },
      required: ['id', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'terminal_read',
    description: 'Read a terminal card: whether a command is running (and which), the last exit code, the working directory, and the last lines on screen.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Terminal card id.' },
        lines: { type: 'number', description: 'How many lines of screen and scrollback to return (default 80, max 2000).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'terminal_write',
    description:
      'Send input to a terminal card, e.g. an answer to a prompt ("y") or text for an interactive program. Enter is pressed after it unless enter is false. Returns the screen afterwards.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Terminal card id.' },
        input: { type: 'string', description: 'Text to type.' },
        enter: { type: 'boolean', description: 'Press Enter after the text (default true).' },
      },
      required: ['id', 'input'],
      additionalProperties: false,
    },
  },
  {
    name: 'terminal_interrupt',
    description: 'Press Ctrl+C in a terminal card to stop what is running there.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Terminal card id.' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  ...TASK_TOOLS,
]

const clampSeconds = (v, dflt) => {
  const n = Number(v)
  return Math.min(120, Math.max(0, Number.isFinite(n) ? n : dflt))
}
const textResult = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] })

function resolveTargetId(browserOps, artifactId) {
  if (artifactId && String(artifactId).trim()) return String(artifactId).trim()
  const cards = browserOps.list()
  if (cards.length === 1) return cards[0].artifactId
  if (cards.length === 0) throw new Error('No live browser cards are currently open on the board. Use browser_open to open one.')
  throw new Error(
    `Multiple browser cards are open (${cards.map((c) => `${c.artifactId}: ${c.url}`).join(', ')}). Pass artifactId explicitly.`,
  )
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    let tooLarge = false
    req.on('data', (chunk) => {
      if (tooLarge) return
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
        const err = new Error('Request body too large')
        err.statusCode = 413
        reject(err)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) return
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve(null)
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('Invalid JSON'))
      }
    })
    req.on('error', reject)
  })
}

function createBrowserMcpServer(browserOps, extra = {}) {
  const { boardBridge, fileText, terminal } = extra
  const defaultToken = crypto.randomBytes(24).toString('hex')
  /** Per-thread Bearer tokens: token -> { projectId, threadId, codebasePath } */
  const tokenContexts = new Map()
  const keyToToken = new Map()
  const sessionId = 'cb-mcp-' + crypto.randomUUID().slice(0, 12)
  let server = null
  let port = 0

  function authContext(authHeader) {
    const prefix = 'Bearer '
    if (!authHeader.startsWith(prefix)) return null
    const tok = authHeader.slice(prefix.length)
    if (tok === defaultToken) return { projectId: undefined, threadId: undefined, codebasePath: undefined }
    return tokenContexts.get(tok) ?? null
  }

  async function callTool(name, args = {}, ctx = {}) {
    // ─── Delegated tasks (the task threads live on the board; the renderer runs them) ───
    if (name === 'orchestrator_capabilities' || name === 'delegate_task' || name === 'task_status' || name === 'task_cancel') {
      if (!boardBridge) throw new Error('Board MCP bridge is not connected.')
      const board = (op, a) => boardBridge.call({ op, projectId: ctx.projectId, threadId: ctx.threadId, args: a })
      const { mode, ...rest } = args
      const res = await board(name, name === 'task_status' ? { id: args.id } : name === 'delegate_task' ? { ...rest, mode } : args)
      if (name !== 'delegate_task' || mode !== 'wait') return textResult(res)
      // mode "wait": hand back the result if it comes within WAIT_MS (then the parent isn't woken for it).
      const until = Date.now() + WAIT_MS
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, 1000))
        const st = await board('task_status', { id: res.id, consume: true }).catch(() => null)
        if (st && st.status !== 'running') return textResult({ ...st, mode: 'wait' })
      }
      return textResult({
        ...res,
        status: 'running',
        next: 'Still running after 45 seconds. Completion wakes this thread with a message; do not wait on it or poll it.',
      })
    }

    // ─── Board & Card MCP Tools ──────────────────────────────────────────────
    if (name === 'board_list' || name === 'card_read' || name === 'thread_read' || name === 'card_create' || name === 'card_update' || name === 'card_delete') {
      if (!boardBridge) throw new Error('Board MCP bridge is not connected.')
      const value = await boardBridge.call({
        op: name,
        projectId: ctx.projectId,
        threadId: ctx.threadId,
        args,
      })
      return {
        content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      }
    }

    // ─── Terminal cards (a pty per card in the main process; the card itself lives on the board) ───
    if (name.startsWith('terminal_')) {
      if (!boardBridge || !terminal) throw new Error('Terminals are not available.')
      const board = (op, a) => boardBridge.call({ op, projectId: ctx.projectId, threadId: ctx.threadId, args: a })
      if (name === 'terminal_open') {
        const card = await board('terminal_open', { title: args.title, placement: args.placement, near: args.near })
        terminal.ensure({ cardId: card.id, cwd: card.cwd })
        if (!args.command) return textResult(card)
        const res = await terminal.run({ cardId: card.id, command: args.command, cwd: card.cwd, waitMs: clampSeconds(args.waitSeconds, 5) * 1000 })
        return textResult({ ...card, ...res, id: card.id })
      }
      const id = String(args.id || '').trim()
      const card = await board('terminal_lookup', { id })
      if (name === 'terminal_run') {
        const res = await terminal.run({ cardId: id, command: args.command, cwd: card.cwd, waitMs: clampSeconds(args.waitSeconds, 30) * 1000 })
        return textResult({ ...res, link: card.link })
      }
      terminal.ensure({ cardId: id, cwd: card.cwd })
      if (name === 'terminal_read') {
        return textResult({ ...(await terminal.read({ cardId: id, lines: Math.min(2000, Number(args.lines) || 80) })), link: card.link })
      }
      if (name === 'terminal_write') {
        terminal.write({ cardId: id, data: String(args.input ?? '') + (args.enter === false ? '' : '\r') })
        await new Promise((r) => setTimeout(r, 400))
        return textResult({ ...(await terminal.read({ cardId: id, lines: 40 })), link: card.link })
      }
      if (name === 'terminal_interrupt') {
        terminal.interrupt({ cardId: id })
        await new Promise((r) => setTimeout(r, 300))
        return textResult({ ...(await terminal.read({ cardId: id, lines: 20 })), link: card.link })
      }
      throw new Error(`Unknown tool: ${name}`)
    }

    if (name === 'file_read') {
      if (!fileText) throw new Error('File reading is not available.')
      const raw = String(args.path || '').trim()
      if (!raw) throw new Error('path is required')
      const abs = path.isAbsolute(raw) || !ctx.codebasePath ? raw : path.join(ctx.codebasePath, raw)
      const value = await fileText({ path: abs, offset: args.offset, limit: args.limit })
      const header = `${value.path} · characters ${value.offset}-${value.offset + value.text.length} of ${value.total}${value.hasMore ? ' (more: call again with a higher offset)' : ''}`
      return { content: [{ type: 'text', text: `${header}\n\n${value.text}` }] }
    }

    // ─── Live Browser MCP Tools ──────────────────────────────────────────────
    if (name === 'browser_list') {
      const cards = browserOps.list()
      return {
        content: [{ type: 'text', text: JSON.stringify({ browsers: cards }, null, 2) }],
      }
    }
    if (name === 'browser_console') {
      const id = resolveTargetId(browserOps, args.artifactId)
      const diag = browserOps.getDiagnostics({ artifactId: id })
      return {
        content: [{ type: 'text', text: JSON.stringify({ artifactId: id, ...diag }, null, 2) }],
      }
    }
    if (name === 'browser_snapshot') {
      const id = resolveTargetId(browserOps, args.artifactId)
      const snap = await browserOps.captureContext({
        artifactId: id,
        includeScreenshot: true,
        includeElements: true,
        fromAgent: true,
      })
      if (!snap) throw new Error(`Browser card ${id} is not mounted`)
      const { screenshotBase64, ...summary } = snap
      const content = [{ type: 'text', text: JSON.stringify(summary, null, 2) }]
      if (args.includeImage && screenshotBase64) {
        content.push({ type: 'image', data: screenshotBase64, mimeType: 'image/png' })
      }
      return { content }
    }
    if (name === 'browser_act') {
      const id = resolveTargetId(browserOps, args.artifactId)
      const res = await browserOps.act({
        artifactId: id,
        action: args.action,
        url: args.url,
        selector: args.selector,
        text: args.text,
        key: args.key,
        deltaY: args.deltaY,
        fromAgent: true,
      })
      return {
        content: [{ type: 'text', text: JSON.stringify({ artifactId: id, ...res }, null, 2) }],
      }
    }
    if (name === 'browser_open') {
      const res = await browserOps.requestOpenCard({
        projectId: ctx.projectId,
        threadId: ctx.threadId,
        placement: args.placement,
        near: args.near,
        url: args.url,
        title: args.title,
        viewportPreset: args.viewportPreset,
      })
      return textResult(res?.artifactId ? { ...res, link: `codeboard://card/${res.artifactId}` } : res)
    }
    throw new Error(`Unknown tool: ${name}`)
  }

  async function handleRpc(msg, ctx) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } }
    }
    const { id, method, params } = msg
    if (id === undefined) return null

    try {
      if (method === 'initialize') {
        const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26'
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: requested,
            capabilities: { tools: {} },
            serverInfo: { name: 'codeboard', version: '0.4.0' },
            instructions: MCP_INSTRUCTIONS,
          },
        }
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} }
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
      }
      if (method === 'tools/call') {
        const toolName = String(params?.name || '')
        const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
        try {
          const result = await callTool(toolName, toolArgs, ctx)
          return { jsonrpc: '2.0', id, result }
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: err?.message || String(err) }],
            },
          }
        }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
    } catch (err) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: err?.message || String(err) } }
    }
  }

  const handler = async (req, res) => {
    const pathname = (req.url || '/').split('?')[0]
    if (pathname !== '/mcp') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
      return
    }
    const ctx = authContext(String(req.headers.authorization || ''))
    if (!ctx) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }
    if (req.method === 'DELETE') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST, DELETE', 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Method not allowed' }))
      return
    }

    let payload
    try {
      payload = await readJsonBody(req)
    } catch (err) {
      res.writeHead(err.statusCode || 400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: err.message } }))
      return
    }

    if (Array.isArray(payload) && payload.length > 0) {
      const replies = (await Promise.all(payload.map((m) => handleRpc(m, ctx)))).filter(Boolean)
      if (!replies.length) {
        res.writeHead(202, { 'mcp-session-id': sessionId })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': sessionId })
      res.end(JSON.stringify(replies))
      return
    }

    const reply = await handleRpc(payload, ctx)
    if (!reply) {
      res.writeHead(202, { 'mcp-session-id': sessionId })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': sessionId })
    res.end(JSON.stringify(reply))
  }

  return {
    async start() {
      if (server) return this.getConfig()
      server = http.createServer((req, res) => {
        void handler(req, res).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: err?.message || 'Internal error' } }))
          } else {
            res.end()
          }
        })
      })
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const addr = server.address()
      port = typeof addr === 'object' && addr ? addr.port : 0
      return this.getConfig()
    },
    async stop() {
      if (!server) return
      const s = server
      server = null
      port = 0
      const closed = new Promise((resolve) => s.close(resolve))
      s.closeAllConnections?.()
      await closed
    },
    getConfig(ctx) {
      if (!server || !port) return null
      let token = defaultToken
      if (ctx?.threadId) {
        const key = `${ctx.projectId || ''}:${ctx.threadId}`
        token = keyToToken.get(key)
        if (!token) {
          token = crypto.randomBytes(24).toString('hex')
          keyToToken.set(key, token)
        }
        tokenContexts.set(token, {
          projectId: ctx.projectId,
          threadId: ctx.threadId,
          codebasePath: ctx.codebasePath,
        })
      }
      const url = `http://127.0.0.1:${port}/mcp`
      return {
        url,
        token,
        mcpServerEntry: {
          type: 'http',
          url,
          headers: { Authorization: `Bearer ${token}` },
        },
      }
    },
  }
}

module.exports = { createBrowserMcpServer }
