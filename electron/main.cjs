const { app, BrowserWindow, Menu, ipcMain, dialog, shell } = require('electron')
const path = require('node:path')
const { createAgentBridge } = require('./agent.cjs')
const { serveBoard } = require('./board.cjs')
const { attachBrowserWindowSecurity, ops: browserOps, serveBrowser } = require('./browser.cjs')
const { createBrowserMcpServer } = require('./browser-mcp.cjs')
const { serveFiles } = require('./files.cjs')
const { registerAssets, serveAssets, BOARD_SCHEME } = require('./assets.cjs')
const { serveTerminal, terminalOps } = require('./terminal.cjs')
const { createDeviceManager, registerDeviceScheme, serveDevices } = require('./devices.cjs')
const { createCardFileService, registerFileScheme, serveCardFiles, FILE_SCHEME } = require('./card-files.cjs')

registerAssets()
registerDeviceScheme()
registerFileScheme()

app.setName('Codeboard')
if (process.env.CODEBOARD_DATA_DIR) {
  app.setPath('userData', process.env.CODEBOARD_DATA_DIR)
} else {
  app.setPath('userData', path.join(app.getPath('appData'), 'Codeboard'))
}

function openWindow() {
  const window = new BrowserWindow({
    title: 'Codeboard',
    width: 1400,
    height: 920,
    minWidth: 820,
    minHeight: 620,
    backgroundColor: '#141517',
    ...(process.platform === 'darwin' && {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 18, y: 17 },
    }),
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      // Chromium's built-in PDF viewer, for PDF cards and slide previews.
      plugins: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })
  attachBrowserWindowSecurity(window)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  // Subframes can show board files, sandboxed srcdoc widgets, or trusted video embeds.
  const ALLOWED_EMBED_PREFIXES = [
    BOARD_SCHEME + ':',
    FILE_SCHEME + ':',
    'chrome-extension://',
    'about:srcdoc',
    'https://www.youtube.com/embed/',
    'https://www.youtube-nocookie.com/embed/',
    'https://player.vimeo.com/',
    'https://www.loom.com/embed/',
  ]
  window.webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !ALLOWED_EMBED_PREFIXES.some((p) => event.url.startsWith(p))) {
      event.preventDefault()
    }
  })
  window.loadFile(path.join(__dirname, '../dist/index.html'))
}

const pendingMcpBoardCalls = new Map()
ipcMain.handle('board:mcp-reply', (_event, { requestId, ok, value, error }) => {
  const waiter = pendingMcpBoardCalls.get(String(requestId || ''))
  if (!waiter) return { ok: false }
  clearTimeout(waiter.timer)
  pendingMcpBoardCalls.delete(waiter.id)
  if (ok) waiter.resolve(value)
  else waiter.reject(new Error(error || 'Board MCP call failed'))
  return { ok: true }
})

const mcpBoardBridge = {
  call({ op, projectId, threadId, args }) {
    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
    if (!win) return Promise.reject(new Error('No Codeboard window is open'))
    const id = 'bmcp-' + require('node:crypto').randomBytes(8).toString('hex')
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingMcpBoardCalls.delete(id)
        reject(new Error(`Board MCP call "${op}" timed out`))
      }, 15_000)
      pendingMcpBoardCalls.set(id, { id, resolve, reject, timer })
      win.webContents.send('board:mcp-request', { requestId: id, op, projectId, threadId, args })
    })
  },
}

const browserMcp = createBrowserMcpServer(browserOps, { boardBridge: mcpBoardBridge, fileText: (args) => cardFiles.fileText(args) })
const cardFiles = createCardFileService({
  dialog,
  shell,
  cacheDir: path.join(app.getPath('userData'), 'previews'),
  emit: (payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('cardfiles:event', payload)
    }
  },
})
const devices = createDeviceManager({
  stateDir: path.join(app.getPath('userData'), 'devices'),
  emit: (payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('devices:event', payload)
    }
  },
})
const mcpDeps = {
  getMcpConfig: (ctx) => {
    const base = browserMcp.getConfig(ctx)
    // A thread that references a device card gets agent-device's MCP server, pinned to that device.
    const agentDevice = ctx?.device ? devices.agentMcpServer({ threadId: ctx.threadId, device: ctx.device }) : null
    if (!agentDevice) return base
    return { ...(base || {}), extraServers: [agentDevice] }
  },
  emitAgentEvent: (payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('agent:event', payload)
    }
  },
}

const agent = !app.isPackaged && process.env.CODEBOARD_AGENT === 'fake'
  ? require('../tests/fake-agent.cjs').createFakeRunner(mcpDeps)
  : createAgentBridge(mcpDeps)
// A renderer reload can replay a dispatch before its thread ID was saved.
const dispatches = new Map()
ipcMain.handle('agent', async (_event, op, args) => {
  if (!args?.requestId || (op !== 'start' && op !== 'send')) return agent.handle(op, args)
  const key = args.requestId
  if (dispatches.has(key)) return dispatches.get(key)
  const pending = agent.handle(op, args)
  dispatches.set(key, pending)
  try {
    const result = await pending
    if (!result.ok) dispatches.delete(key)
    else setTimeout(() => dispatches.delete(key), 120_000).unref?.()
    return result
  } catch (error) {
    dispatches.delete(key)
    throw error
  }
})

// Quit waits for the device hub to stop (SIGTERM, then SIGKILL after a grace period) so it never outlives the app.
let hubStoppedForQuit = false
app.on('before-quit', (event) => {
  if (!hubStoppedForQuit && devices._hubState()) {
    event.preventDefault()
    hubStoppedForQuit = true
    void devices.stopHub().catch(() => devices.stopHubNow()).finally(() => app.quit())
    return
  }
  devices.stopHubNow()
  cardFiles.closeAll()
  agent.close()
  terminalOps.disposeAll()
  void browserMcp.stop()
})

app.whenReady().then(() => {
  serveFiles()
  serveBoard()
  serveBrowser()
  serveTerminal()
  serveAssets()
  serveDevices(devices)
  serveCardFiles(cardFiles)
  // Stop a hub left behind by a crashed previous run (checked by PID, start time and command line).
  void devices.reapStaleHub().catch(() => {})
  void browserMcp.start().catch(() => {})
  const canUpdate = app.isPackaged && process.platform === 'darwin'
  const check = canUpdate && require('./updates.cjs').createUpdates(
    require('electron-updater').autoUpdater, options => dialog.showMessageBox(options), app.getVersion(),
  )
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
      ...(check ? [{ role: 'help', submenu: [{ label: 'Check for Updates…', click: () => check(true) }] }] : []),
    ]),
  )
  openWindow()
  if (check) {
    void check()
    const timer = setInterval(check, 4 * 60 * 60 * 1000)
    app.once('will-quit', () => clearInterval(timer))
  }
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) openWindow()
  })
})
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
