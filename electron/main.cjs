const { app, BrowserWindow, Menu, ipcMain, dialog } = require('electron')
const path = require('node:path')
const { createAgentBridge } = require('./agent.cjs')
const { serveBoard } = require('./board.cjs')
const { serveFiles } = require('./files.cjs')
const { servePlan } = require('./plan.cjs')
const { registerAssets, serveAssets, SCHEME, BOARD_SCHEME } = require('./assets.cjs')

registerAssets()

app.setName('Codeboard')
if (process.env.CODEBOARD_DATA_DIR) {
  app.setPath('userData', process.env.CODEBOARD_DATA_DIR)
} else {
  app.setPath('userData', path.join(app.getPath('appData'), 'Codeboard'))
  adoptPreviewData(path.join(app.getPath('appData'), 'Codeboard-Canvas-Test'), app.getPath('userData'))
}

// Builds before 0.3 kept canvas boards in a separate preview folder. Copy them over once.
function adoptPreviewData(from, to) {
  const fs = require('node:fs')
  try {
    if (fs.existsSync(path.join(to, 'canvas-projects.json'))) return
    if (!fs.existsSync(path.join(from, 'canvas-projects.json'))) return
    fs.mkdirSync(to, { recursive: true })
    fs.copyFileSync(path.join(from, 'canvas-projects.json'), path.join(to, 'canvas-projects.json'))
    if (fs.existsSync(path.join(from, 'boards'))) {
      fs.cpSync(path.join(from, 'boards'), path.join(to, 'boards'), { recursive: true, force: false, errorOnExist: false })
    }
  } catch (e) {
    console.error('Could not copy preview boards:', e)
  }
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
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  // Subframes can show plan/board files, sandboxed srcdoc widgets, or trusted video embeds.
  const ALLOWED_EMBED_PREFIXES = [
    SCHEME + ':',
    BOARD_SCHEME + ':',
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

const agent = !app.isPackaged && process.env.CODEBOARD_AGENT === 'fake'
  ? require('../tests/fake-agent.cjs').createFakeRunner()
  : createAgentBridge()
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
    return result
  } catch (error) {
    dispatches.delete(key)
    throw error
  }
})

app.on('before-quit', () => agent.close())

app.whenReady().then(() => {
  serveFiles()
  serveBoard()
  servePlan()
  serveAssets()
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
