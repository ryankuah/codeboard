// Open web links and reveal plan files in Finder.
const { ipcMain, shell } = require('electron')
const fs = require('node:fs')
const { inside } = require('./plan.cjs')

function serveFiles() {
  ipcMain.handle('files', async (_event, op, args = {}) => {
    try {
      if (op === 'openLink') {
        const url = String(args.url || '')
        if (!/^https?:\/\//i.test(url)) throw new Error('Only web links open outside the app')
        if (process.env.CODEBOARD_AGENT !== 'fake') await shell.openExternal(url)
        return { ok: true }
      }
      if (op === 'revealPlan') {
        const target = inside(String(args.project), String(args.path || ''))
        if (!fs.existsSync(target)) throw new Error('Not in the plan yet: ' + (args.path || '.'))
        if (fs.statSync(target).isDirectory()) shell.openPath(target)
        else shell.showItemInFolder(target)
        return { ok: true }
      }
      return { ok: false, error: 'Unknown operation ' + op }
    } catch (e) {
      return { ok: false, error: e?.message || String(e) }
    }
  })
}

module.exports = { serveFiles }
