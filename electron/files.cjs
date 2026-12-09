// Open web links and local repo file paths in the user's browser or editor.
const { ipcMain, shell } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

function serveFiles() {
  ipcMain.handle('files', async (_event, op, args = {}) => {
    try {
      if (op === 'openLink') {
        const url = String(args.url || '')
        if (!/^https?:\/\//i.test(url)) throw new Error('Only web links open outside the app')
        if (process.env.CODEBOARD_AGENT !== 'fake') await shell.openExternal(url)
        return { ok: true }
      }
      if (op === 'openPath') {
        const raw = String(args.filePath || '').trim()
        if (!raw) throw new Error('Missing file path')
        const resolved = path.resolve(raw)
        if (!fs.existsSync(resolved)) throw new Error(`File not found: ${resolved}`)
        if (process.env.CODEBOARD_AGENT !== 'fake') await shell.openPath(resolved)
        return { ok: true }
      }
      return { ok: false, error: 'Unknown operation ' + op }
    } catch (e) {
      return { ok: false, error: e?.message || String(e) }
    }
  })
}

module.exports = { serveFiles }
