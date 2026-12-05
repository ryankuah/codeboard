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

// ─── Where boards live ───────────────────────────────────────────────────────
// A board whose project has a code folder is stored inside that folder at
// <folder>/.codeboard/boards/<id>/, which carries its own `.gitignore` of `*` so Git never tracks it.
// Boards of projects without a folder stay in <userData>/boards/<id>/.

const REPO_DIR = '.codeboard'
const dirIndex = new Map()

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** `<folder>/.codeboard/boards`, or undefined when the folder is unset or missing. */
function repoBoardsDir(codebasePath) {
  if (typeof codebasePath !== 'string' || !codebasePath.trim()) return undefined
  const root = path.resolve(codebasePath)
  return isDir(root) ? path.join(root, REPO_DIR, 'boards') : undefined
}

/** Create `<folder>/.codeboard` with a self-ignoring `.gitignore`, so nothing in it is ever tracked. */
function ensureUntracked(boardsRoot) {
  const store = path.dirname(boardsRoot)
  fs.mkdirSync(boardsRoot, { recursive: true })
  const ignore = path.join(store, '.gitignore')
  if (!fs.existsSync(ignore)) {
    fs.writeFileSync(ignore, '# Codeboard planning boards: kept beside the code, never committed.\n*\n')
  }
}

function projectBoardsRoot(projectId, projects = readProjects()) {
  const proj = projects.find((p) => p.id === projectId)
  return proj ? repoBoardsDir(proj.codebasePath) : undefined
}

/** Every folder that may hold boards: the app's own plus each project's code folder. */
function boardRoots(projects = readProjects(), previous = []) {
  const roots = [boardsDir()]
  for (const p of [...projects, ...previous]) {
    const r = repoBoardsDir(p.codebasePath)
    if (r && !roots.includes(r)) roots.push(r)
  }
  return roots
}

function scanBoardDirs(projects, previous) {
  dirIndex.clear()
  for (const root of boardRoots(projects, previous)) {
    if (!isDir(root)) continue
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || !SAFE_ID.test(entry.name)) continue
      if (!fs.existsSync(path.join(root, entry.name, 'board.json'))) continue
      if (!dirIndex.has(entry.name)) dirIndex.set(entry.name, path.join(root, entry.name))
    }
  }
}

function boardDirOf(id) {
  const clean = String(id || '')
  if (!SAFE_ID.test(clean)) throw new Error('Bad board id')
  const known = dirIndex.get(clean)
  if (known && isDir(known)) return known
  scanBoardDirs()
  return dirIndex.get(clean) ?? path.join(boardsDir(), clean)
}

function moveDir(from, to) {
  if (path.resolve(from) === path.resolve(to)) return
  fs.mkdirSync(path.dirname(to), { recursive: true })
  if (fs.existsSync(to)) fs.rmSync(to, { recursive: true, force: true })
  try {
    fs.renameSync(from, to)
  } catch (e) {
    if (e?.code !== 'EXDEV') throw e
    fs.cpSync(from, to, { recursive: true })
    fs.rmSync(from, { recursive: true, force: true })
  }
}

/** Put a board where its project says it belongs, moving its folder (assets included) if needed. */
function placeBoard(id, projectId, projects) {
  const current = boardDirOf(id)
  const repoRoot = projectBoardsRoot(projectId, projects)
  if (repoRoot) ensureUntracked(repoRoot)
  const target = path.join(repoRoot ?? boardsDir(), id)
  if (fs.existsSync(current) && path.resolve(current) !== path.resolve(target)) moveDir(current, target)
  dirIndex.set(id, target)
  return target
}

function readBoardProjectId(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'board.json'), 'utf8'))
    return typeof parsed?.projectId === 'string' ? parsed.projectId : undefined
  } catch {
    return undefined
  }
}

/** Move every board to the folder its project currently points at (after a folder is set or changed). */
function relocateBoards(projects = readProjects(), previous = []) {
  scanBoardDirs(projects, previous)
  for (const [id, dir] of [...dirIndex]) {
    const projectId = readBoardProjectId(dir)
    if (!projectId) continue
    const repoRoot = projectBoardsRoot(projectId, projects)
    const expected = path.join(repoRoot ?? boardsDir(), id)
    if (path.resolve(expected) !== path.resolve(dir)) placeBoard(id, projectId, projects)
  }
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
    const projects = readProjects()
    relocateBoards(projects)
    const items = []
    for (const [name, boardDir] of dirIndex) {
      const entry = { name }
      const file = path.join(boardDir, 'board.json')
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
          dir: boardDir,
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
      lifeCodebase: process.env.CODEBOARD_LIFE_CODEBASE || undefined,
      projects,
      boards: items,
    }
  },
  saveProjects({ projects }) {
    if (!Array.isArray(projects)) throw new Error('Invalid projects payload')
    const previous = readProjects()
    writeAtomic(projectsFile(), JSON.stringify(projects, null, 2) + '\n')
    relocateBoards(projects, previous)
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
    const dir = placeBoard(board.id, typeof board.projectId === 'string' ? board.projectId : undefined)
    const file = path.join(dir, 'board.json')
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
  async openFolder({ target } = {}) {
    const dir = typeof target === 'string' ? path.resolve(target) : ''
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error('Folder not found: ' + (target || ''))
    if (process.env.CODEBOARD_AGENT !== 'fake') {
      const err = await shell.openPath(dir)
      if (err) throw new Error(err)
    }
    return { path: dir }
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
