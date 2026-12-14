// Local file store. Projects are listed in <userData>/canvas-projects.json; each project's board lives
// inside its repository folder at <codebasePath>/.codeboard/ (board.json, assets/, elements/<id>/),
// falling back to <userData>/boards/<projectId>/ for legacy projects without a folder.
const { app, dialog, ipcMain, safeStorage } = require('electron')
const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { writeAtomic } = require('./card-files.cjs')

const SAFE_ID = /^[\w-]{1,80}$/
const SAFE_SECRET_NAME = /^[A-Z0-9_]{1,64}$/
const SHELL_META_RE = /[;&|`$<>()\n\r]/
const ASSET = /\.(png|jpe?g|gif|webp|avif|bmp|svg|html|mp4|webm|mov|m4v|ogv)$/i
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i
const VIDEO_EXT = /\.(mp4|webm|mov|m4v|ogv)$/i
const MAX_PROXY_BYTES = 2 * 1024 * 1024
const MAX_FS_BYTES = 2 * 1024 * 1024
const MAX_EXEC_BYTES = 512 * 1024
const EXEC_TIMEOUT_MS = 60_000
const MAX_PROXY_REDIRECTS = 5

const activeExecChildren = new Set()

const boardsDir = () => path.join(app.getPath('userData'), 'boards')
const secretsDir = () => path.join(app.getPath('userData'), 'secrets')
const projectsFile = () => path.join(app.getPath('userData'), 'canvas-projects.json')

function hostMatchesPattern(hostname, pattern) {
  const h = String(hostname || '').trim().toLowerCase()
  const p = String(pattern || '').trim().toLowerCase()
  if (!h || !p) return false
  if (h === p) return true
  if (p.startsWith('*.')) {
    const suffix = p.slice(1)
    return h.endsWith(suffix) && h.length > suffix.length
  }
  return false
}

function secretsFileOf(projectId) {
  const clean = String(projectId || '')
  if (!SAFE_ID.test(clean)) throw new Error('Bad project id')
  return path.join(secretsDir(), `${clean}.json`)
}

function readSecretsMap(projectId) {
  try {
    const raw = JSON.parse(fs.readFileSync(secretsFileOf(projectId), 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

function writeSecretsMap(projectId, map) {
  writeAtomic(secretsFileOf(projectId), JSON.stringify(map, null, 2) + '\n')
}

function decryptSecretEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  if (entry.encrypted && safeStorage?.isEncryptionAvailable?.()) {
    return safeStorage.decryptString(Buffer.from(String(entry.value || ''), 'base64'))
  }
  return typeof entry.value === 'string' ? entry.value : null
}

function substituteSecrets(input, targetHost, secretsMap, usedHosts) {
  if (typeof input !== 'string' || !input.includes('{{secret:')) return input
  return input.replace(/\{\{secret:([A-Z0-9_]{1,64})\}\}/g, (_m, name) => {
    const entry = secretsMap[name]
    if (!entry) throw new Error(`Secret "${name}" is not configured for this project.`)
    if (!hostMatchesPattern(targetHost, entry.host)) {
      throw new Error(`Secret "${name}" is bound to "${entry.host}" and cannot be sent to "${targetHost}".`)
    }
    const val = decryptSecretEntry(entry)
    if (val === null) throw new Error(`Unable to decrypt secret "${name}".`)
    if (usedHosts) usedHosts.add(entry.host)
    return val
  })
}

function readProjects() {
  try {
    const parsed = JSON.parse(fs.readFileSync(projectsFile(), 'utf8'))
    return Array.isArray(parsed) ? parsed.filter((p) => p && typeof p === 'object' && SAFE_ID.test(String(p.id))) : []
  } catch {
    return []
  }
}

function projectById(projectId) {
  const clean = String(projectId || '')
  if (!SAFE_ID.test(clean)) throw new Error('Bad project id')
  return readProjects().find((p) => p.id === clean)
}

function boardDirOf(projectId, codebasePathOverride) {
  const clean = String(projectId || '')
  if (!SAFE_ID.test(clean)) throw new Error('Bad project id')
  const folder = codebasePathOverride || projectById(clean)?.codebasePath
  if (typeof folder === 'string' && folder.trim()) {
    return path.join(path.resolve(folder.trim()), '.codeboard')
  }
  return path.join(boardsDir(), clean)
}

// <repo>/.codeboard/ carries its own .gitignore: the board's layout, threads and logs stay out of Git, while what the
// user made on the board (documents in files/, pictures in assets/, widgets in elements/) is committed with the code.
// Written only when missing, so a user's edits to it are kept.
const CODEBOARD_GITIGNORE = [
  '# Codeboard: the board itself (layout, threads, logs) stays out of Git.',
  '# Documents (files/), pictures (assets/) and widgets (elements/) are yours, so they are committed.',
  '*',
  '!.gitignore',
  '!files/',
  '!files/**',
  '!assets/',
  '!assets/**',
  '!elements/',
  '!elements/**',
  '',
].join('\n')

function ensureCodeboardDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  const ignore = path.join(dir, '.gitignore')
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, CODEBOARD_GITIGNORE)
}

function resolveFolderPath(folderPath) {
  const clean = String(folderPath || '').trim()
  if (!clean) throw new Error('Folder path is required')
  return path.resolve(/^~(?:[\\/]|$)/.test(clean) ? path.join(os.homedir(), clean.slice(1)) : clean)
}

function elementDirOf(projectId, elementId) {
  const cleanEl = String(elementId || '')
  if (!SAFE_ID.test(cleanEl)) throw new Error('Bad element id')
  return { cleanEl, dir: path.join(boardDirOf(projectId), 'elements', cleanEl) }
}

function isBoardAsset(name) {
  return typeof name === 'string' && path.basename(name) === name && !name.startsWith('.') && ASSET.test(name) && !/[\n"]/.test(name)
}

function boardAssetPath(projectId, filename) {
  if (!isBoardAsset(filename)) throw new Error('Bad asset name')
  const root = path.join(boardDirOf(projectId), 'assets')
  const { target } = safeResolveInside(root, filename)
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) throw new Error('Asset not found')
  return target
}

function readBoardAsset(projectId, filename) {
  return fs.readFileSync(boardAssetPath(projectId, filename))
}

const MEDIA_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|svg|mp4|webm|mov|m4v|ogv)$/i

/** The project folder (real path) and whether `abs` is inside it; undefined when the project has no folder. */
function projectRootOf(projectId) {
  const folder = projectById(projectId)?.codebasePath
  if (typeof folder !== 'string' || !folder.trim()) return undefined
  const resolved = path.resolve(folder.trim())
  return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved
}

function insideRoot(root, abs) {
  let real = abs
  try {
    real = fs.realpathSync(abs)
  } catch {
    // Missing files are checked by the caller.
  }
  const rel = path.relative(root, real)
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : undefined
}

/**
 * An image or video inside the project folder, by project-relative or absolute path. Replies, docs and HTML cards show
 * project images through board-asset://<project>/<path>; only media files, and nothing outside the folder.
 */
/** An image or video inside the project folder, by project-relative or absolute path. */
function projectMediaPath(projectId, p) {
  const root = projectRootOf(projectId)
  let clean = String(p || '').replace(/^file:\/\/(localhost)?/i, '')
  try {
    clean = decodeURI(clean)
  } catch {
    // keep as written
  }
  if (!root || !MEDIA_EXT.test(clean)) throw new Error('Not found')
  const rel = path.isAbsolute(clean) ? insideRoot(root, clean) : clean
  if (!rel) throw new Error('Not found')
  const { target } = safeResolveInside(root, rel)
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) throw new Error('Not found')
  return target
}

function readBoardElementFile(projectId, elementId, filename = 'index.html') {
  const { dir: root } = elementDirOf(projectId, elementId)
  const cleanFile = String(filename || 'index.html')
  if (path.basename(cleanFile) !== cleanFile || cleanFile.startsWith('.') || /[\n"]/.test(cleanFile)) {
    throw new Error('Bad element file')
  }
  const { target } = safeResolveInside(root, cleanFile)
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) throw new Error('Element file not found')
  return fs.readFileSync(target)
}

function safeResolveInside(rootDir, relPath = '.') {
  const root = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir)
  const target = path.resolve(root, String(relPath || '.'))
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error('Path escapes the project folder')
  }
  // Check nearest existing ancestor for symlink escape (and reject dangling symlinks).
  let probe = target
  while (!fs.existsSync(probe)) {
    try {
      if (fs.lstatSync(probe).isSymbolicLink()) {
        throw new Error('Path escapes the project folder via symlink')
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
    const parent = path.dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  let realTarget = target
  if (fs.existsSync(probe)) {
    const real = fs.realpathSync(probe)
    if (real !== root && !real.startsWith(root + path.sep)) {
      throw new Error('Path escapes the project folder via symlink')
    }
    realTarget = path.join(real, path.relative(probe, target))
  }
  return { root, target, realTarget }
}

function isGitPath(root, targetPath) {
  const rel = path.relative(root, targetPath)
  return rel === '.git' || rel.startsWith('.git' + path.sep)
}

function buildExecEnv() {
  const extra = [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
  const parts = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of extra) if (!parts.includes(dir)) parts.push(dir)
  return { ...process.env, PATH: parts.join(path.delimiter) }
}

function sanitizeAssetFilename(original, fallbackExt = '.png') {
  const ext = (path.extname(original || '').toLowerCase() || fallbackExt).replace(/[^a-z0-9.]/g, '')
  const validExt = ASSET.test('x' + ext) ? ext : fallbackExt
  const base = path
    .basename(original || 'asset', path.extname(original || ''))
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'asset'
  return `${base}-${crypto.randomUUID().slice(0, 8)}${validExt}`
}

const MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/svg+xml': '.svg',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-m4v': '.m4v',
  'video/ogg': '.ogv',
}

// HTML widgets written inline in agent replies. A srcdoc/data:/blob: frame would inherit the app's CSP (no inline
// scripts), so the renderer hands the page here and frames it from board-asset://<board>/widgets/<name>, which serves
// it with the widget CSP. Kept in memory (the reply holds the source) and capped.
const inlineWidgets = new Map()
const INLINE_WIDGET_LIMIT = 200

function readInlineWidget(name) {
  const html = inlineWidgets.get(name)
  if (html === undefined) throw new Error('Unknown widget')
  return html
}

const ops = {
  listSkills({ projectId, provider }) {
    return require('./skills.cjs').listSkills(projectById(projectId)?.codebasePath, provider)
  },
  putInlineWidget({ html }) {
    const buf = Buffer.from(String(html ?? ''), 'utf8')
    const name = `${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24)}.html`
    inlineWidgets.delete(name)
    inlineWidgets.set(name, buf)
    while (inlineWidgets.size > INLINE_WIDGET_LIMIT) inlineWidgets.delete(inlineWidgets.keys().next().value)
    return name
  },
  list() {
    return { projects: readProjects() }
  },
  saveProjects({ projects }) {
    if (!Array.isArray(projects)) throw new Error('Invalid projects payload')
    writeAtomic(projectsFile(), JSON.stringify(projects, null, 2) + '\n')
    return { savedAt: Date.now() }
  },
  defaultParentDir() {
    const home = os.homedir()
    const projects = path.join(home, 'Projects')
    return fs.existsSync(projects) ? projects : home
  },
  createFolder({ folderPath }) {
    const abs = resolveFolderPath(folderPath)
    fs.mkdirSync(abs, { recursive: true })
    ensureCodeboardDir(path.join(abs, '.codeboard'))
    return { path: abs, name: path.basename(abs) }
  },
  ensureProjectFolder({ folderPath }) {
    const abs = resolveFolderPath(folderPath)
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error('Folder does not exist')
    }
    ensureCodeboardDir(path.join(abs, '.codeboard'))
    return { path: abs, name: path.basename(abs) }
  },
  read({ projectId, codebasePath }) {
    const file = path.join(boardDirOf(projectId, codebasePath), 'board.json')
    if (!fs.existsSync(file)) return null
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      parsed = undefined
    }
    if (parsed && typeof parsed === 'object' && (parsed.version === 4 || parsed.version === 5)) return parsed
    // A damaged board, or one from a newer Codeboard: the renderer starts an empty board and will save over this file,
    // so keep a copy beside it first.
    const backup = `board.unreadable-${Date.now()}.json`
    fs.copyFileSync(file, path.join(path.dirname(file), backup))
    const why = Number(parsed?.version) > 5 ? 'was saved by a newer version of Codeboard' : "couldn't be read"
    throw new Error(`This project's board.json ${why}, so it opened empty. The old file was kept as ${backup} next to it.`)
  },
  save({ board, codebasePath }) {
    if (!board || typeof board !== 'object') throw new Error('Invalid board payload')
    const dir = boardDirOf(board.projectId, codebasePath)
    // Projects linked to a folder: make sure the board's own .gitignore is there (older boards predate it).
    if (path.basename(dir) === '.codeboard') ensureCodeboardDir(dir)
    const file = path.join(dir, 'board.json')
    writeAtomic(file, JSON.stringify(board, null, 2) + '\n')
    return { file, savedAt: Date.now() }
  },
  delete({ projectId }) {
    const proj = projectById(projectId)
    // Never delete files inside a user's repository folder; only remove legacy userData board storage.
    if (!proj?.codebasePath) {
      fs.rmSync(path.join(boardsDir(), String(projectId)), { recursive: true, force: true })
    }
    return true
  },
  async pickCodebase() {
    const result = await dialog.showOpenDialog({
      title: 'Choose project folder',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || !result.filePaths.length) return null
    return result.filePaths[0]
  },
  async pickMedia() {
    const result = await dialog.showOpenDialog({
      title: 'Add images, video or audio',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: 'Images, video & audio',
          extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'mp4', 'webm', 'mov', 'm4v', 'ogv', 'mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac'],
        },
      ],
    })
    if (result.canceled || !result.filePaths.length) return []
    return result.filePaths
  },
  pathExists({ target }) {
    return typeof target === 'string' && target.length > 0 && fs.existsSync(target)
  },
  importAsset({ projectId, filePath, dataUrl, filename }) {
    const assetsDir = path.join(boardDirOf(projectId), 'assets')
    fs.mkdirSync(assetsDir, { recursive: true })
    let buf
    let outName
    if (typeof filePath === 'string' && filePath.trim()) {
      const abs = path.resolve(filePath.trim())
      if (!fs.existsSync(abs)) throw new Error('Source file not found')
      buf = fs.readFileSync(abs)
      outName = sanitizeAssetFilename(filename || path.basename(abs))
    } else if (typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
      const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/i.exec(dataUrl)
      if (!m) throw new Error('Invalid data URL')
      const mime = (m[1] || 'image/png').toLowerCase()
      const ext = MIME_TO_EXT[mime] || '.png'
      buf = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8')
      outName = sanitizeAssetFilename(filename || `media${ext}`, ext)
    } else {
      throw new Error('Provide filePath or dataUrl')
    }
    const dest = path.join(assetsDir, outName)
    writeAtomic(dest, buf)
    const kind = VIDEO_EXT.test(outName) ? 'video' : 'image'
    return { name: outName, absPath: dest, relPath: path.join('.codeboard', 'assets', outName), kind }
  },
  /**
   * Where an image from a reply lives in the project, for dragging it onto the board: a project-relative path for files
   * already in the project (no copy); files outside it and data: URLs are copied into .codeboard/assets/ once (named by
   * content, so the same picture isn't copied twice); web images stay URLs and are never downloaded again.
   */
  resolveImageSrc({ projectId, src }) {
    const s = String(src || '').trim()
    if (/^https?:\/\//i.test(s)) return { url: s }
    const root = projectRootOf(projectId)
    if (!root) throw new Error('This project has no folder')
    const assetsDir = path.join(root, '.codeboard', 'assets')
    const toFile = (abs) => ({ file: insideRoot(root, abs).split(path.sep).join('/') })
    const copyIn = (buf, name) => {
      const rawExt = (path.extname(name).toLowerCase() || '.png').replace(/[^a-z0-9.]/g, '')
      const ext = IMAGE_EXT.test('x' + rawExt) ? rawExt : '.png'
      const stem = path.basename(name, path.extname(name)).replace(/[^\w .-]+/g, '-').replace(/^\.+/, '').trim().slice(0, 60) || 'image'
      const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8)
      fs.mkdirSync(assetsDir, { recursive: true })
      const dest = path.join(assetsDir, `${stem}-${hash}${ext}`)
      if (!fs.existsSync(dest)) writeAtomic(dest, buf)
      return toFile(dest)
    }
    if (/^data:image\//i.test(s)) {
      const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/i.exec(s)
      if (!m) throw new Error('Invalid data URL')
      const ext = MIME_TO_EXT[(m[1] || 'image/png').toLowerCase()] || '.png'
      const buf = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8')
      return copyIn(buf, `image${ext}`)
    }
    let p = s.replace(/^file:\/\/(localhost)?/i, '')
    try {
      p = decodeURI(p)
    } catch {
      // keep as written
    }
    let abs
    if (path.isAbsolute(p)) abs = p
    else if (!/[\\/]/.test(p) && fs.existsSync(path.join(assetsDir, p))) abs = path.join(assetsDir, p)
    else abs = safeResolveInside(root, p).target
    if (!IMAGE_EXT.test(abs)) throw new Error(`Not an image: ${s}`)
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`Image not found: ${s}`)
    if (insideRoot(root, abs)) return toFile(abs)
    return copyIn(fs.readFileSync(abs), path.basename(abs))
  },
  assetAbsPath({ projectId, name }) {
    if (!isBoardAsset(name)) throw new Error('Bad asset name')
    return path.join(boardDirOf(projectId), 'assets', name)
  },
  writeElementHtml({ projectId, elementId, html }) {
    const { cleanEl, dir } = elementDirOf(projectId, elementId)
    const file = path.join(dir, 'index.html')
    writeAtomic(file, String(html ?? ''))
    return { absPath: file, relPath: path.join('.codeboard', 'elements', cleanEl, 'index.html') }
  },
  readElementHtml({ projectId, elementId }) {
    const { dir } = elementDirOf(projectId, elementId)
    const file = path.join(dir, 'index.html')
    if (!fs.existsSync(file)) return null
    return fs.readFileSync(file, 'utf8')
  },
  elementAbsPath({ projectId, elementId }) {
    const { dir } = elementDirOf(projectId, elementId)
    return path.join(dir, 'index.html')
  },
  deleteElementFiles({ projectId, elementId }) {
    const { dir } = elementDirOf(projectId, elementId)
    fs.rmSync(dir, { recursive: true, force: true })
    return true
  },
  readElementState({ projectId, elementId }) {
    const { dir } = elementDirOf(projectId, elementId)
    const file = path.join(dir, 'state.json')
    if (!fs.existsSync(file)) return null
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  },
  writeElementState({ projectId, elementId, state }) {
    const { dir } = elementDirOf(projectId, elementId)
    const file = path.join(dir, 'state.json')
    writeAtomic(file, JSON.stringify(state ?? null, null, 2) + '\n')
    return { savedAt: Date.now() }
  },
  elementFs({ projectId, op, relPath = '.', content }) {
    const proj = projectById(projectId)
    if (!proj?.codebasePath) throw new Error('Project has no linked folder')
    const { root, target, realTarget } = safeResolveInside(proj.codebasePath, relPath)
    if (op === 'list') {
      if (!fs.existsSync(target)) return []
      const entries = fs.readdirSync(target, { withFileTypes: true })
      return entries
        .filter((e) => e.name !== '.git' && e.name !== 'node_modules')
        .map((e) => {
          const full = path.join(target, e.name)
          let st
          try {
            st = fs.statSync(full)
          } catch {
            try {
              st = fs.lstatSync(full)
            } catch {
              return null
            }
          }
          const isDir = st.isDirectory()
          return {
            name: e.name,
            path: path.relative(root, full).split(path.sep).join('/'),
            kind: isDir ? 'dir' : 'file',
            size: isDir ? 0 : st.size,
          }
        })
        .filter(Boolean)
        .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1))
    }
    if (op === 'read') {
      let st
      try {
        st = fs.statSync(target)
      } catch {
        throw new Error('File not found')
      }
      if (st.isDirectory()) throw new Error('File not found')
      if (st.size > MAX_FS_BYTES) throw new Error('File exceeds 2 MB limit')
      return fs.readFileSync(target, 'utf8')
    }
    if (op === 'write') {
      if (realTarget === root) throw new Error('Cannot overwrite project root')
      if (isGitPath(root, realTarget)) throw new Error('Cannot write inside .git')
      const text = String(content ?? '')
      const bytes = Buffer.byteLength(text, 'utf8')
      if (bytes > MAX_FS_BYTES) throw new Error('Content exceeds 2 MB limit')
      writeAtomic(target, text)
      return { path: path.relative(root, target).split(path.sep).join('/'), bytes }
    }
    if (op === 'mkdir') {
      if (isGitPath(root, realTarget)) throw new Error('Cannot create directories inside .git')
      fs.mkdirSync(target, { recursive: true })
      return { path: path.relative(root, target).split(path.sep).join('/') }
    }
    if (op === 'delete') {
      if (realTarget === root || isGitPath(root, realTarget)) throw new Error('Refused to delete protected path')
      fs.rmSync(target, { recursive: true, force: true })
      return true
    }
    throw new Error('Unknown elementFs op: ' + op)
  },
  elementExec({ projectId, command, args }) {
    const proj = projectById(projectId)
    if (!proj?.codebasePath || !fs.existsSync(proj.codebasePath)) {
      throw new Error('Project has no linked folder')
    }
    const rawCmd = String(command || '').trim()
    if (!rawCmd) throw new Error('Command is required')
    let bin = rawCmd
    let argv = []
    if (Array.isArray(args)) {
      argv = args.map(String)
    } else {
      // Argv-only execution (shell: false): reject shell metacharacters instead of invoking a shell.
      if (SHELL_META_RE.test(rawCmd)) {
        throw new Error('Shell operators are not allowed in element exec. Pass an explicit command and args array.')
      }
      const parts = rawCmd.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || []
      bin = (parts[0] || '').replace(/^["']|["']$/g, '')
      argv = parts.slice(1).map((p) => p.replace(/^["']|["']$/g, ''))
    }
    if (!bin) throw new Error('Command is required')
    const started = Date.now()
    return new Promise((resolve, reject) => {
      const child = spawn(bin, argv, { cwd: proj.codebasePath, env: buildExecEnv(), shell: false })
      activeExecChildren.add(child)
      let stdout = ''
      let stderr = ''
      let killed = false
      let killTimer = null
      const cleanup = () => {
        activeExecChildren.delete(child)
        clearTimeout(timer)
        if (killTimer) clearTimeout(killTimer)
      }
      const timer = setTimeout(() => {
        killed = true
        try {
          child.kill('SIGTERM')
        } catch {
          /* ignore */
        }
        killTimer = setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          } catch {
            /* ignore */
          }
        }, 3_000)
        killTimer.unref?.()
      }, EXEC_TIMEOUT_MS)
      const append = (cur, chunk) => (cur.length >= MAX_EXEC_BYTES ? cur : (cur + chunk.toString('utf8')).slice(0, MAX_EXEC_BYTES))
      child.stdout?.on('data', (d) => {
        stdout = append(stdout, d)
      })
      child.stderr?.on('data', (d) => {
        stderr = append(stderr, d)
      })
      child.on('error', (err) => {
        cleanup()
        reject(err)
      })
      child.on('close', (code) => {
        cleanup()
        resolve({
          code: typeof code === 'number' ? code : -1,
          stdout,
          stderr: killed ? (stderr ? stderr + '\n' : '') + 'Command timed out after 60s.' : stderr,
          durationMs: Date.now() - started,
        })
      })
    })
  },
  secretsList({ projectId }) {
    const map = readSecretsMap(projectId)
    return Object.entries(map).map(([name, entry]) => ({
      name,
      host: String(entry.host || ''),
      updatedAt: Number(entry.updatedAt || 0),
    }))
  },
  secretsSet({ projectId, name, value, host }) {
    const cleanName = String(name || '').trim().toUpperCase()
    const cleanHost = String(host || '').trim().toLowerCase()
    const cleanVal = String(value ?? '')
    if (!SAFE_SECRET_NAME.test(cleanName)) throw new Error('Secret name must be A-Z, 0-9, or _')
    if (!cleanHost) throw new Error('Allowed host is required')
    if (!cleanVal) throw new Error('Secret value is required')
    const map = readSecretsMap(projectId)
    const canEncrypt = Boolean(safeStorage?.isEncryptionAvailable?.())
    map[cleanName] = {
      host: cleanHost,
      encrypted: canEncrypt,
      value: canEncrypt ? safeStorage.encryptString(cleanVal).toString('base64') : cleanVal,
      updatedAt: Date.now(),
    }
    writeSecretsMap(projectId, map)
    return { ok: true }
  },
  secretsDelete({ projectId, name }) {
    const cleanName = String(name || '').trim().toUpperCase()
    const map = readSecretsMap(projectId)
    if (cleanName in map) {
      delete map[cleanName]
      writeSecretsMap(projectId, map)
    }
    return { ok: true }
  },
  /** Live widgets fetch through here (no CORS limits; host-locked {{secret:NAME}} substitution via Settings -> Secrets). */
  async proxyFetch({ url, method = 'GET', headers = {}, body, projectId } = {}) {
    let parsed
    try {
      parsed = new URL(String(url || ''))
    } catch {
      throw new Error('Invalid URL')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Only http:// and https:// URLs can be fetched')
    const secretsMap = projectId ? readSecretsMap(projectId) : {}
    const usedHosts = new Set()
    const resolvedUrl = substituteSecrets(parsed.toString(), parsed.hostname, secretsMap, usedHosts)
    if (usedHosts.size) {
      let check
      try {
        check = new URL(resolvedUrl)
      } catch {
        throw new Error('Invalid URL after secret substitution')
      }
      if (check.hostname !== parsed.hostname) throw new Error('Secret substitution cannot change the target host')
    }
    let cleanMethod = String(method || 'GET').toUpperCase()
    const cleanHeaders = {}
    for (const [k, v] of Object.entries(headers && typeof headers === 'object' ? headers : {})) {
      if (typeof v === 'string') cleanHeaders[k] = substituteSecrets(v, parsed.hostname, secretsMap, usedHosts)
    }
    let cleanBody =
      cleanMethod === 'GET' || cleanMethod === 'HEAD'
        ? undefined
        : typeof body === 'string'
          ? substituteSecrets(body, parsed.hostname, secretsMap, usedHosts)
          : body
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    try {
      let targetUrl = resolvedUrl
      let res
      // When secrets are attached, check every redirect hop so secrets never leak to an unbound host.
      const manualRedirects = usedHosts.size > 0
      for (let hops = 0; ; hops++) {
        res = await fetch(targetUrl, {
          method: cleanMethod,
          headers: cleanHeaders,
          body: cleanBody,
          redirect: manualRedirects ? 'manual' : 'follow',
          signal: controller.signal,
        })
        if (!manualRedirects || ![301, 302, 303, 307, 308].includes(res.status)) break
        const loc = res.headers.get('location')
        if (!loc) break
        await res.body?.cancel().catch(() => {})
        if (hops >= MAX_PROXY_REDIRECTS) throw new Error('Too many redirects')
        const nextUrl = new URL(loc, targetUrl)
        if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
          throw new Error('Only http:// and https:// URLs can be fetched')
        }
        for (const hostPattern of usedHosts) {
          if (!hostMatchesPattern(nextUrl.hostname, hostPattern)) {
            throw new Error(`Refused redirect to "${nextUrl.hostname}" while sending secrets bound to "${hostPattern}".`)
          }
        }
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && cleanMethod === 'POST')) {
          cleanMethod = 'GET'
          cleanBody = undefined
        }
        targetUrl = nextUrl.toString()
      }
      const declaredLen = Number(res.headers.get('content-length') || 0)
      if (declaredLen > MAX_PROXY_BYTES) {
        await res.body?.cancel().catch(() => {})
        throw new Error('Response exceeded 2 MB')
      }
      const chunks = []
      let total = 0
      if (res.body) {
        for await (const chunk of res.body) {
          total += chunk.byteLength
          if (total > MAX_PROXY_BYTES) {
            controller.abort()
            throw new Error('Response exceeded 2 MB')
          }
          chunks.push(chunk)
        }
      }
      const buf = Buffer.concat(chunks, total)
      const outHeaders = {}
      res.headers.forEach((v, k) => {
        outHeaders[k] = v
      })
      return { ok: res.ok, status: res.status, statusText: res.statusText, headers: outHeaders, text: buf.toString('utf8') }
    } finally {
      clearTimeout(timer)
    }
  },
}

function disposeExec() {
  for (const child of activeExecChildren) {
    try {
      child.kill('SIGTERM')
    } catch {
      /* ignore */
    }
  }
  activeExecChildren.clear()
}

function serveBoard() {
  ipcMain.handle('board', async (_event, op, args) => {
    try {
      if (!Object.hasOwn(ops, op)) return { ok: false, error: 'Unknown board operation ' + op }
      const payload = args && typeof args === 'object' ? args : {}
      return { ok: true, value: await ops[op](payload) }
    } catch (e) {
      return { ok: false, error: e?.message || String(e) }
    }
  })
}

module.exports = {
  serveBoard, disposeExec, boardDirOf, boardAssetPath, readBoardAsset, projectMediaPath,
  readBoardElementFile, readInlineWidget, isBoardAsset, ops }
