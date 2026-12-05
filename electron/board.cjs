// Local file store for free-placement canvas boards.
// Saves each board to <userData>/boards/<boardId>/board.json (separate from legacy Codeboard plans).
const { app, dialog, ipcMain, shell } = require('electron')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const SAFE_ID = /^[\w-]{1,80}$/
const ASSET = /\.(png|jpe?g|gif|webp|avif|svg|html|mp4|webm|mov|m4v|ogv)$/i
const VIDEO_EXT = /\.(mp4|webm|mov|m4v|ogv)$/i
const MAX_IMAGE = 10 * 1024 * 1024
const MAX_VIDEO = 50 * 1024 * 1024
const MAX_VISUAL = 512 * 1024
const MAX_PROXY_BYTES = 2 * 1024 * 1024

const boardsDir = () => path.join(app.getPath('userData'), 'boards')
const projectsFile = () => path.join(app.getPath('userData'), 'canvas-projects.json')

function readProjects() {
  try {
    const parsed = JSON.parse(fs.readFileSync(projectsFile(), 'utf8'))
    return Array.isArray(parsed) ? parsed.filter((p) => p && typeof p === 'object' && typeof p.id === 'string') : []
  } catch {
    return []
  }
}

function boardDirOf(id) {
  const clean = String(id || '')
  if (!SAFE_ID.test(clean)) throw new Error('Bad board id')
  return path.join(boardsDir(), clean)
}

function boardFileOf(id) {
  return path.join(boardDirOf(id), 'board.json')
}

function assetsDirOf(id) {
  return path.join(boardDirOf(id), 'assets')
}

function isBoardAsset(name) {
  return typeof name === 'string' && path.basename(name) === name && !name.startsWith('.') && ASSET.test(name) && !/[\n"]/.test(name)
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = path.join(path.dirname(file), '.board-' + crypto.randomUUID())
  try {
    fs.writeFileSync(temp, data)
    fs.renameSync(temp, file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

function safeSlug(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'asset'
}

function readBoardAsset(boardId, filename) {
  if (!isBoardAsset(filename)) throw new Error('Bad asset name')
  const full = path.join(assetsDirOf(boardId), filename)
  const root = assetsDirOf(boardId)
  if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) throw new Error('Asset not found')
  return fs.readFileSync(full)
}

const ops = {
  info() {
    const dir = boardsDir()
    fs.mkdirSync(dir, { recursive: true })
    return {
      userData: app.getPath('userData'),
      boardsDir: dir,
      noSeed: process.env.CODEBOARD_NO_SEED === '1',
    }
  },
  list() {
    const dir = boardsDir()
    fs.mkdirSync(dir, { recursive: true })
    const items = []
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || !SAFE_ID.test(entry.name)) continue
      const file = path.join(dir, entry.name, 'board.json')
      if (!fs.existsSync(file)) continue
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (!parsed || typeof parsed !== 'object') continue
        items.push({
          id: typeof parsed.id === 'string' ? parsed.id : entry.name,
          projectId: typeof parsed.projectId === 'string' ? parsed.projectId : undefined,
          name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name : entry.name,
          updatedAt: Number(parsed.updatedAt) || 0,
          elementCount: Array.isArray(parsed.elements) ? parsed.elements.filter((e) => !e?.archived).length : 0,
          codebasePath: typeof parsed.codebasePath === 'string' ? parsed.codebasePath : undefined,
        })
      } catch {
        /* ignore malformed board json */
      }
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name))
    return {
      userData: app.getPath('userData'),
      boardsDir: dir,
      noSeed: process.env.CODEBOARD_NO_SEED === '1',
      projects: readProjects(),
      boards: items,
    }
  },
  saveProjects({ projects }) {
    if (!Array.isArray(projects)) throw new Error('Invalid projects payload')
    writeAtomic(projectsFile(), JSON.stringify(projects, null, 2) + '\n')
    return { savedAt: Date.now() }
  },
  read({ id }) {
    const file = boardFileOf(id)
    if (!fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  },
  save({ board }) {
    if (!board || typeof board !== 'object' || !SAFE_ID.test(String(board.id || ''))) {
      throw new Error('Invalid board payload')
    }
    const file = boardFileOf(board.id)
    const dir = boardDirOf(board.id)
    fs.mkdirSync(dir, { recursive: true })
    writeAtomic(file, JSON.stringify(board, null, 2) + '\n')
    return { dir, file, savedAt: Date.now() }
  },
  delete({ id }) {
    const dir = boardDirOf(id)
    fs.rmSync(dir, { recursive: true, force: true })
    return true
  },
  reveal({ id } = {}) {
    const target = id && SAFE_ID.test(String(id)) && fs.existsSync(boardDirOf(id)) ? boardDirOf(id) : boardsDir()
    fs.mkdirSync(target, { recursive: true })
    if (process.env.CODEBOARD_AGENT !== 'fake') shell.openPath(target)
    return { path: target }
  },
  async pickCodebase() {
    const result = await dialog.showOpenDialog({
      title: 'Choose codebase folder',
      properties: ['openDirectory'],
    })
    if (result.canceled || !result.filePaths.length) return null
    return result.filePaths[0]
  },
  pathExists({ target }) {
    return typeof target === 'string' && target.length > 0 && fs.existsSync(target)
  },
  attachAsset({ boardId, name, bytes }) {
    const rawName = String(name || '')
    const ext = path.extname(rawName).toLowerCase()
    const base = safeSlug(path.basename(rawName, ext))
    if (!ASSET.test(base + ext)) throw new Error('Only images, videos, and HTML files can be attached')
    const buf = Buffer.from(bytes)
    const isVideo = VIDEO_EXT.test(ext)
    const max = ext === '.html' ? MAX_VISUAL : isVideo ? MAX_VIDEO : MAX_IMAGE
    if (buf.byteLength === 0 || buf.byteLength > max) {
      throw new Error(
        ext === '.html'
          ? 'HTML files can be up to 512 KB'
          : isVideo
            ? 'Videos can be up to 50 MB'
            : 'Images can be up to 10 MB',
      )
    }
    const dir = assetsDirOf(boardId)
    fs.mkdirSync(dir, { recursive: true })
    let filename = base + ext
    for (let n = 2; fs.existsSync(path.join(dir, filename)); n++) filename = `${base}-${n}${ext}`
    fs.writeFileSync(path.join(dir, filename), buf, { flag: 'wx' })
    return { filename }
  },
  async proxyFetch({ url, method = 'GET', headers = {}, body } = {}) {
    let parsed
    try {
      parsed = new URL(String(url || ''))
    } catch {
      throw new Error('Invalid URL')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Live API fetch only supports http:// and https:// URLs')
    }
    const cleanMethod = String(method || 'GET').toUpperCase()
    const cleanHeaders = {}
    if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) {
        if (typeof k === 'string' && typeof v === 'string') cleanHeaders[k] = v
      }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    try {
      const res = await fetch(parsed.toString(), {
        method: cleanMethod,
        headers: cleanHeaders,
        body: cleanMethod === 'GET' || cleanMethod === 'HEAD' ? undefined : body,
        signal: controller.signal,
      })
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.byteLength > MAX_PROXY_BYTES) {
        throw new Error('API response exceeded 2 MB limit')
      }
      const outHeaders = {}
      res.headers.forEach((v, k) => {
        outHeaders[k] = v
      })
      return {
        ok: res.ok,
        status: res.status,
        statusText: res.statusText,
        headers: outHeaders,
        text: buf.toString('utf8'),
      }
    } finally {
      clearTimeout(timer)
    }
  },
}

function serveBoard() {
  ipcMain.handle('board', async (_event, op, args = {}) => {
    try {
      const fn = ops[op]
      if (!Object.hasOwn(ops, op)) return { ok: false, error: 'Unknown board operation ' + op }
      const value = await fn(args)
      return { ok: true, value }
    } catch (e) {
      return { ok: false, error: e?.message || String(e) }
    }
  })
}

module.exports = { serveBoard, boardsDir, boardDirOf, readBoardAsset, isBoardAsset, ops }
