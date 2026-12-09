const assert = require('node:assert/strict')
const Module = require('node:module')
const test = require('node:test')
const { createBrowserMcpServer } = require('../electron/browser-mcp.cjs')

function loadBrowserModule() {
  const orig = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: { on() {}, getPath: () => '/tmp' },
        BrowserWindow: { getAllWindows: () => [] },
        dialog: {},
        ipcMain: { handle() {} },
        session: { fromPartition: () => ({ getUserAgent: () => 'Mozilla/5.0 Electron/45.0 Chrome/134.0', setUserAgent() {} }) },
        webContents: { fromId: () => null },
      }
    }
    return orig.call(this, request, parent, isMain)
  }
  try {
    delete require.cache[require.resolve('../electron/browser.cjs')]
    return require('../electron/browser.cjs')
  } finally {
    Module._load = orig
  }
}

test('electron browser helpers enforce http(s) URLs and strip Electron from User-Agent', () => {
  const { isAllowedBrowserUrl, isLocalhostUrl, cleanUserAgent, BROWSER_PARTITION, ops } = loadBrowserModule()
  assert.equal(BROWSER_PARTITION, 'persist:codeboard-browser')
  assert.equal(isAllowedBrowserUrl('http://localhost:3000'), true)
  assert.equal(isAllowedBrowserUrl('https://github.com/ryankuah/codeboard'), true)
  assert.equal(isAllowedBrowserUrl('about:blank'), true)
  assert.equal(isAllowedBrowserUrl('file:///etc/passwd'), false)
  assert.equal(isAllowedBrowserUrl('javascript:alert(1)'), false)
  assert.equal(isAllowedBrowserUrl('board-asset://p/elements/el-1/index.html'), false)
  assert.equal(isLocalhostUrl('http://localhost:3000/app'), true)
  assert.equal(isLocalhostUrl('http://127.0.0.1:5173'), true)
  assert.equal(isLocalhostUrl('https://example.com'), false)
  assert.throws(() => ops.requestOpenCard({ url: '' }), /Only http/)

  const ua = cleanUserAgent('Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Codeboard/0.3.0 Chrome/134.0.0.0 Electron/45.5.0 Safari/537.36')
  assert.equal(ua.includes('Electron'), false)
  assert.equal(ua.includes('Codeboard'), false)
  assert.match(ua, /Chrome\/134\.0\.0\.0/)
})

test('browser MCP server enforces Bearer auth and serves initialize, tools/list, and tool calls over HTTP', async () => {
  const actions = []
  const fakeOps = {
    list: () => [
      { artifactId: 'br-1', projectId: 'p1', url: 'http://localhost:3000', title: 'Local App', consoleErrorCount: 1, networkErrorCount: 0, agentControlAllowed: true, paused: false },
    ],
    getDiagnostics: () => ({ consoleErrors: ['[error] boom'], networkErrors: [] }),
    captureContext: async ({ artifactId }) => ({
      artifactId,
      url: 'http://localhost:3000',
      title: 'Local App',
      text: 'Hello world',
      elements: [{ tag: 'button', selector: '#go', label: 'Go' }],
      consoleErrors: ['[error] boom'],
      networkErrors: [],
      screenshotBase64: 'iVBORw0KGgo=',
    }),
    act: async (req) => {
      actions.push(req)
      return { ok: true, clicked: { tag: 'button', text: 'Go' } }
    },
    requestOpenCard: async (req) => ({ artifactId: 'br-2', url: req.url, title: req.title || 'Mobile' }),
  }

  const mcp = createBrowserMcpServer(fakeOps)
  const cfg = await mcp.start()
  try {
    // Missing auth is rejected.
    const unauth = await fetch(cfg.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    assert.equal(unauth.status, 401)

    const rpc = async (method, params) => {
      const res = await fetch(cfg.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      assert.equal(res.status, 200)
      return res.json()
    }

    const init = await rpc('initialize', { protocolVersion: '2025-03-26' })
    assert.equal(init.result.serverInfo.name, 'codeboard')

    const tools = await rpc('tools/list')
    assert.deepEqual(
      tools.result.tools.map((t) => t.name),
      [
        'board_list',
        'card_read',
        'thread_read',
        'card_create',
        'file_read',
        'card_update',
        'browser_list',
        'browser_snapshot',
        'browser_act',
        'browser_console',
        'browser_open',
      ],
    )

    const snap = await rpc('tools/call', { name: 'browser_snapshot', arguments: { includeImage: true } })
    assert.equal(snap.result.content.length, 2)
    assert.equal(snap.result.content[1].type, 'image')

    const act = await rpc('tools/call', { name: 'browser_act', arguments: { action: 'click', text: 'Go' } })
    assert.equal(act.result.isError, undefined)
    assert.equal(actions.length, 1)
    assert.equal(actions[0].artifactId, 'br-1')
    assert.equal(actions[0].fromAgent, true)

    const opened = await rpc('tools/call', {
      name: 'browser_open',
      arguments: { url: 'http://localhost:3000/mobile', viewportPreset: 'mobile' },
    })
    assert.match(opened.result.content[0].text, /br-2/)

    // Empty JSON-RPC batch returns -32600 Invalid Request.
    const emptyBatch = await fetch(cfg.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` },
      body: '[]',
    })
    assert.equal(emptyBatch.status, 200)
    assert.equal((await emptyBatch.json()).error.code, -32600)
  } finally {
    await mcp.stop()
  }
})
