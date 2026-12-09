// Unified local Streamable HTTP MCP server exposing Codeboard board cards, threads,
// card creation/editing, and live browser cards to Claude Agent SDK & Codex app-server.
// Binds strictly to 127.0.0.1 with per-thread Bearer tokens (plus a default launch token).
const crypto = require('node:crypto')
const http = require('node:http')
const path = require('node:path')

const MAX_BODY_BYTES = 1024 * 1024

const MCP_INSTRUCTIONS =
  'You are working inside Codeboard. Use board_list, card_read, thread_read, card_create, card_update, file_read, and browser_* tools when the user refers to board cards or asks to create or update documents or interactive HTML panels. When the user asks for an app, tool or dashboard, create it with card_create placement "main".'

const HTML_PANEL_API_DOC =
  'For kind="html", write a self-contained HTML snippet (HTML + <style> + <script>). It is saved to .codeboard/elements/<id>/index.html and runs in a sandboxed frame. ' +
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
      'placement "subcard" (default) attaches it to the thread and opens it in the thread\'s side panel. ' +
      'Use placement "main" when the user asked for an app, tool or dashboard: the new card takes the thread\'s place on the board and the thread becomes its subcard. ' +
      HTML_PANEL_API_DOC,
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['doc', 'html'], description: 'Card kind to create.' },
        title: { type: 'string', description: 'Concise card title.' },
        content: { type: 'string', description: 'Markdown for doc (HTML is converted to Markdown); complete HTML/CSS/JS snippet for html.' },
        placement: {
          type: 'string',
          enum: ['subcard', 'main'],
          description: '"subcard" (default) attaches to the thread; "main" puts the card in the thread\'s place with the thread as its subcard. Use "main" for apps, tools and dashboards.',
        },
      },
      required: ['kind', 'title', 'content'],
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
    description: 'Open a new live browser card directly on the user’s Codeboard canvas (e.g. a localhost route or a mobile viewport alongside desktop).',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) URL to open (e.g. http://localhost:3000/settings).' },
        title: { type: 'string', description: 'Optional card title.' },
        viewportPreset: { type: 'string', enum: ['desktop', 'mobile'], description: 'Initial card width preset (default: desktop).' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
]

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
  const { boardBridge, fileText } = extra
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
    // ─── Board & Card MCP Tools ──────────────────────────────────────────────
    if (name === 'board_list' || name === 'card_read' || name === 'thread_read' || name === 'card_create' || name === 'card_update') {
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
        url: args.url,
        title: args.title,
        viewportPreset: args.viewportPreset,
      })
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      }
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
