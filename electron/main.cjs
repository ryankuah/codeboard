const { app, BrowserWindow, Menu, dialog, ipcMain } = require('electron')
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

const agent = createAgentBridge(dialog)
ipcMain.handle('agent', (_event, op, args) => agent.handle(op, args))

let closing = false
app.on('before-quit', (event) => {
  if (closing) return
  closing = true
  event.preventDefault()
  Promise.race([agent.close(), new Promise((r) => setTimeout(r, 2000))]).finally(() => app.quit())
})

app.whenReady().then(() => {
  serveFiles()
  servePlan()
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
    ]),
  )
  openWindow()
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) openWindow()
  })
})
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
