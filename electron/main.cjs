const { app, BrowserWindow, Menu, ipcMain, dialog } = require('electron')
const path = require('node:path')
const { createAgentBridge } = require('./agent.cjs')
const { serveFiles } = require('./files.cjs')
const { servePlan } = require('./plan.cjs')

if (process.env.CODEBOARD_DATA_DIR)
  app.setPath('userData', process.env.CODEBOARD_DATA_DIR)
app.setName('Codeboard')

function openWindow() {
  const window = new BrowserWindow({
    title: 'Codeboard',
    width: 1320,
    height: 910,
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
  servePlan()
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
