// Local file store. Projects are listed in <userData>/canvas-projects.json; each project's board lives
// inside its repository folder at <codebasePath>/.codeboard/ (board.json, assets/, elements/<id>/),
// falling back to <userData>/boards/<projectId>/ for legacy projects without a folder.
const { app, dialog, ipcMain, safeStorage } = require('electron')
const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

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

function substituteSecrets(input, targetHost, secretsMap) {
  if (typeof input !== 'string' || !input.includes('{{secret:')) return input
  return input.replace(/\{\{secret:([A-Z0-9_]{1,64})\}\}/g, (_m, name) => {
    const entry = secretsMap[name]
    if (!entry) throw new Error(`Secret "${name}" is not configured for this project.`)
    if (!hostMatchesPattern(targetHost, entry.host)) {
      throw new Error(`Secret "${name}" is bound to "${entry.host}" and cannot be sent to "${targetHost}".`)
    }
    const val = decryptSecretEntry(entry)
    if (val === null) throw new Error(`Unable to decrypt secret "${name}".`)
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

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = path.join(path.dirname(file), '.tmp-' + crypto.randomUUID())
  try {
    fs.writeFileSync(temp, data)
    fs.renameSync(temp, file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

function isBoardAsset(name) {
  return typeof name === 'string' && path.basename(name) === name && !name.startsWith('.') && ASSET.test(name) && !/[\n"]/.test(name)
}

function readBoardAsset(projectId, filename) {
  if (!isBoardAsset(filename)) throw new Error('Bad asset name')
  const root = path.join(boardDirOf(projectId), 'assets')
  const full = path.join(root, filename)
  if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) throw new Error('Asset not found')
  return fs.readFileSync(full)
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
function readProjectMedia(projectId, p) {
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
  return fs.readFileSync(target)
}

function readBoardElementFile(projectId, elementId, filename = 'index.html') {
  const cleanEl = String(elementId || '')
  if (!SAFE_ID.test(cleanEl)) throw new Error('Bad element id')
  const cleanFile = String(filename || 'index.html')
  if (path.basename(cleanFile) !== cleanFile || cleanFile.startsWith('.') || /[\n"]/.test(cleanFile)) {
    throw new Error('Bad element file')
  }
  const root = path.join(boardDirOf(projectId), 'elements', cleanEl)
  const full = path.join(root, cleanFile)
  if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) throw new Error('Element file not found')
  return fs.readFileSync(full)
}

function safeResolveInside(rootDir, relPath = '.') {
  const root = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir)
  const target = path.resolve(root, String(relPath || '.'))
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error('Path escapes the project folder')
  }
  // Check nearest existing ancestor for symlink escape.
  let probe = target
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  if (fs.existsSync(probe)) {
    const real = fs.realpathSync(probe)
    if (real !== root && !real.startsWith(root + path.sep)) {
      throw new Error('Path escapes the project folder via symlink')
    }
  }
  return { root, target }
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

const ops = {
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
    const clean = String(folderPath || '').trim()
    if (!clean) throw new Error('Folder path is required')
    const abs = path.resolve(clean.startsWith('~') ? path.join(os.homedir(), clean.slice(1)) : clean)
    fs.mkdirSync(abs, { recursive: true })
    fs.mkdirSync(path.join(abs, '.codeboard'), { recursive: true })
    return { path: abs, name: path.basename(abs) }
  },
  ensureProjectFolder({ folderPath }) {
    const clean = String(folderPath || '').trim()
    if (!clean) throw new Error('Folder path is required')
    const abs = path.resolve(clean.startsWith('~') ? path.join(os.homedir(), clean.slice(1)) : clean)
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error('Folder does not exist')
    }
    fs.mkdirSync(path.join(abs, '.codeboard'), { recursive: true })
    return { path: abs, name: path.basename(abs) }
  },
  read({ projectId, codebasePath }) {
    const file = path.join(boardDirOf(projectId, codebasePath), 'board.json')
    if (!fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  },
  save({ board, codebasePath }) {
    if (!board || typeof board !== 'object') throw new Error('Invalid board payload')
    const dir = boardDirOf(board.projectId, codebasePath)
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
      title: 'Add images or videos',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Images & Videos', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'mp4', 'webm', 'mov', 'm4v', 'ogv'] },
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
    const kind = VIDEO_EXT.test(outName) ? 'video' : IMAGE_EXT.test(outName) ? 'image' : 'image'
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
      const ext = (path.extname(name).toLowerCase() || '.png').replace(/[^a-z0-9.]/g, '')
      const stem = path.basename(name, path.extname(name)).replace(/[^\w .-]+/g, '-').trim().slice(0, 60) || 'image'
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
    const cleanEl = String(elementId || '')
    if (!SAFE_ID.test(cleanEl)) throw new Error('Bad element id')
    const dir = path.join(boardDirOf(projectId), 'elements', cleanEl)
    const file = path.join(dir, 'index.html')
    writeAtomic(file, String(html ?? ''))
    return { absPath: file, relPath: path.join('.codeboard', 'elements', cleanEl, 'index.html') }
  },
  readElementHtml({ projectId, elementId }) {
    const cleanEl = String(elementId || '')
    if (!SAFE_ID.test(cleanEl)) throw new Error('Bad element id')
    const file = path.join(boardDirOf(projectId), 'elements', cleanEl, 'index.html')
    if (!fs.existsSync(file)) return null
    return fs.readFileSync(file, 'utf8')
  },
  elementAbsPath({ projectId, elementId }) {
    const cleanEl = String(elementId || '')
    if (!SAFE_ID.test(cleanEl)) throw new Error('Bad element id')
    return path.join(boardDirOf(projectId), 'elements', cleanEl, 'index.html')
  },
  deleteElementFiles({ projectId, elementId }) {
    const cleanEl = String(elementId || '')
    if (!SAFE_ID.test(cleanEl)) throw new Error('Bad element id')
    const dir = path.join(boardDirOf(projectId), 'elements', cleanEl)
    fs.rmSync(dir, { recursive: true, force: true })
    return true
  },
  readElementState({ projectId, elementId }) {
    const cleanEl = String(elementId || '')
    if (!SAFE_ID.test(cleanEl)) throw new Error('Bad element id')
    const file = path.join(boardDirOf(projectId), 'elements', cleanEl, 'state.json')
    if (!fs.existsSync(file)) return null
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  },
  writeElementState({ projectId, elementId, state }) {
    const cleanEl = String(elementId || '')
    if (!SAFE_ID.test(cleanEl)) throw new Error('Bad element id')
    const file = path.join(boardDirOf(projectId), 'elements', cleanEl, 'state.json')
    writeAtomic(file, JSON.stringify(state ?? null, null, 2) + '\n')
    return { savedAt: Date.now() }
  },
  elementFs({ projectId, op, relPath = '.', content }) {
    const proj = projectById(projectId)
    if (!proj?.codebasePath) throw new Error('Project has no linked folder')
    const { root, target } = safeResolveInside(proj.codebasePath, relPath)
    if (op === 'list') {
      if (!fs.existsSync(target)) return []
      const entries = fs.readdirSync(target, { withFileTypes: true })
      return entries
        .filter((e) => e.name !== '.git' && e.name !== 'node_modules')
        .map((e) => {
          const full = path.join(target, e.name)
          const st = fs.statSync(full)
          return {
            name: e.name,
            path: path.relative(root, full).split(path.sep).join('/'),
            kind: e.isDirectory() ? 'dir' : 'file',
            size: e.isDirectory() ? 0 : st.size,
          }
        })
        .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1))
    }
    if (op === 'read') {
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) throw new Error('File not found')
      const st = fs.statSync(target)
      if (st.size > MAX_FS_BYTES) throw new Error('File exceeds 2 MB limit')
      return fs.readFileSync(target, 'utf8')
    }
    if (op === 'write') {
      if (target === root) throw new Error('Cannot overwrite project root')
      const rel = path.relative(root, target)
      if (rel === '.git' || rel.startsWith('.git' + path.sep)) throw new Error('Cannot write inside .git')
      const text = String(content ?? '')
      if (Buffer.byteLength(text, 'utf8') > MAX_FS_BYTES) throw new Error('Content exceeds 2 MB limit')
      writeAtomic(target, text)
      return { path: rel.split(path.sep).join('/'), bytes: Buffer.byteLength(text, 'utf8') }
    }
    if (op === 'mkdir') {
      fs.mkdirSync(target, { recursive: true })
      return { path: path.relative(root, target).split(path.sep).join('/') }
    }
    if (op === 'delete') {
      const rel = path.relative(root, target)
      if (!rel || rel === '.git' || rel.startsWith('.git' + path.sep)) throw new Error('Refused to delete protected path')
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
      let stdout = ''
      let stderr = ''
      let killed = false
      const timer = setTimeout(() => {
        killed = true
        child.kill('SIGTERM')
      }, EXEC_TIMEOUT_MS)
      const append = (cur, chunk) => (cur.length >= MAX_EXEC_BYTES ? cur : (cur + chunk.toString('utf8')).slice(0, MAX_EXEC_BYTES))
      child.stdout?.on('data', (d) => {
        stdout = append(stdout, d)
      })
      child.stderr?.on('data', (d) => {
        stderr = append(stderr, d)
      })
      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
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
  /** Live widgets fetch through here (no CORS limits; host-locked {{secret:NAME}} substitution, not advertised yet). */
  async proxyFetch({ url, method = 'GET', headers = {}, body, projectId } = {}) {
    let parsed
    try {
      parsed = new URL(String(url || ''))
    } catch {
      throw new Error('Invalid URL')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Only http:// and https:// URLs can be fetched')
    const secretsMap = projectId ? readSecretsMap(projectId) : {}
    const resolvedUrl = substituteSecrets(parsed.toString(), parsed.hostname, secretsMap)
    const cleanMethod = String(method || 'GET').toUpperCase()
    const cleanHeaders = {}
    for (const [k, v] of Object.entries(headers && typeof headers === 'object' ? headers : {})) {
      if (typeof v === 'string') cleanHeaders[k] = substituteSecrets(v, parsed.hostname, secretsMap)
    }
    const cleanBody =
      cleanMethod === 'GET' || cleanMethod === 'HEAD'
        ? undefined
        : typeof body === 'string'
          ? substituteSecrets(body, parsed.hostname, secretsMap)
          : body
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    try {
      const res = await fetch(resolvedUrl, {
        method: cleanMethod,
        headers: cleanHeaders,
        body: cleanBody,
        signal: controller.signal,
      })
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.byteLength > MAX_PROXY_BYTES) throw new Error('Response exceeded 2 MB')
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

function serveBoard() {
  ipcMain.handle('board', async (_event, op, args = {}) => {
    try {
      if (!Object.hasOwn(ops, op)) return { ok: false, error: 'Unknown board operation ' + op }
      return { ok: true, value: await ops[op](args) }
    } catch (e) {
      return { ok: false, error: e?.message || String(e) }
    }
  })
}

module.exports = { serveBoard, boardsDir, boardDirOf, readBoardAsset, readProjectMedia, readBoardElementFile, isBoardAsset, ops }
