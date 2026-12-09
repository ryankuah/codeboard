// Open web links and local repo file paths in the user's browser or editor.
const { ipcMain, shell } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

function serveFiles() {
  ipcMain.handle('files', async (_event, op, args) => {
    try {
      const a = args && typeof args === 'object' ? args : {}
      if (op === 'openLink') {
        const url = String(a.url || '')
        let parsed
        try {
          parsed = new URL(url)
        } catch {
          throw new Error('Only web links open outside the app')
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('Only web links open outside the app')
        }
        if (process.env.CODEBOARD_AGENT !== 'fake') await shell.openExternal(parsed.toString())
        return { ok: true }
      }
      if (op === 'openPath') {
        const raw = String(a.filePath || '').trim()
        if (!raw) throw new Error('Missing file path')
        const resolved = path.resolve(raw)
        if (!fs.existsSync(resolved)) throw new Error(`File not found: ${resolved}`)
        if (process.env.CODEBOARD_AGENT !== 'fake') {
          const err = await shell.openPath(resolved)
          if (err) throw new Error(err)
        }
        return { ok: true }
      }
      return { ok: false, error: 'Unknown operation ' + op }
    } catch (e) {
      return { ok: false, error: e?.message || String(e) }
    }
  })
}

module.exports = { serveFiles }
