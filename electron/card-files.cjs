// Files behind file-backed cards: atomic reads/writes, watching, dialogs, the read-only codeboard-file:// protocol
// (PDF previews), per-format helpers (sheets via ExcelJS) and file_read text.
//
// Self-writes: every write records the content hash before the rename lands, and the watcher only reports a change
// when the disk hash differs from the last hash the app saw or wrote, so a card never "reloads" its own save.
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { execFile } = require('node:child_process')

const FILE_SCHEME = 'codeboard-file'
const WATCH_DEBOUNCE_MS = 80

const hashOf = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

/** What the watcher compares to tell whether a file changed: its hash, or size and mtime for big files. */
function fingerprintOf(abs) {
  const st = fs.statSync(abs)
  if (st.size > HASH_LIMIT) return `big:${st.size}:${Math.round(st.mtimeMs)}`
  return hashOf(fs.readFileSync(abs))
}

function writeAtomic(abs, buf, writeOpts) {
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.cbtmp`)
  try {
    fs.writeFileSync(tmp, buf, writeOpts)
    fs.renameSync(tmp, abs)
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    throw err
  }
}

function moveFile(from, to) {
  try {
    fs.renameSync(from, to)
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err
    fs.copyFileSync(from, to)
    fs.rmSync(from)
  }
}

const MIME = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
}

/** Files bigger than this (videos, mostly) are fingerprinted by size and time instead of hashing every byte. */
const HASH_LIMIT = 16 * 1024 * 1024

/** Does git ignore `rel` (a path inside the repo)? false when git isn't available. */
function gitIgnores(codebasePath, rel) {
  return new Promise((resolve) => {
    execFile('git', ['check-ignore', '-q', '--no-index', rel], { cwd: codebasePath, timeout: 10_000 }, (err) => {
      resolve(!err) // exit 0: ignored; exit 1 (or no git): not ignored
    })
  })
}

/**
 * Make sure `.codeboard/files/` is tracked by git. If the project's .gitignore ignores the whole `.codeboard` folder
 * with a plain rule, rewrite that rule so everything else there stays ignored but files/ doesn't. If git still
 * ignores it (a rule elsewhere), say so, so the user knows documents saved there won't be committed.
 */
async function ensureFilesTracked(codebasePath) {
  const filesDir = path.join(codebasePath, '.codeboard', 'files')
  fs.mkdirSync(filesDir, { recursive: true })
  if (!fs.existsSync(path.join(codebasePath, '.git'))) return { ok: true, note: '' }
  let note = ''
  const gi = path.join(codebasePath, '.gitignore')
  const text = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : ''
  const lines = text.split(/\r?\n/)
  const rule = /^\/?\.codeboard\/?\*?$/
  const idx = lines.findIndex((l) => rule.test(l.trim()))
  if (idx !== -1 && !lines.some((l) => /^!\/?\.codeboard\/files\/?$/.test(l.trim()))) {
    lines.splice(idx, 1, '/.codeboard/*', '!/.codeboard/files/')
    writeAtomic(gi, lines.join('\n'))
    note = 'Updated .gitignore so .codeboard/files/ (your documents) is tracked by git.'
  }
  if (await gitIgnores(codebasePath, '.codeboard/files/probe.md')) {
    return {
      ok: false,
      note: "Git ignores .codeboard/files/, so documents saved there won't be committed. Remove the ignore rule, or use “Save to project folder…” on a document.",
    }
  }
  return { ok: true, note }
}

/** Write `buf` to `abs` only if nothing is there yet, atomically (temp file + hard link). */
function createExclusive(abs, buf) {
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.cbtmp`)
  fs.writeFileSync(tmp, buf)
  try {
    fs.linkSync(tmp, abs) // fails with EEXIST instead of replacing
  } catch (err) {
    if (err?.code === 'EEXIST') throw err
    // Filesystems without hard links: fall back to an exclusive open.
    fs.writeFileSync(abs, buf, { flag: 'wx' })
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

/**
 * @param {{ emit?: (ev: any) => void, dialog?: any, env?: NodeJS.ProcessEnv }} opts
 */
function createCardFileService(opts = {}) {
  const emit = opts.emit ?? (() => {})
  const dialog = opts.dialog
  const shell = opts.shell
  const known = new Map() // abs -> last content hash the app read or wrote
  const dirWatchers = new Map() // dir -> { watcher, files: Map<base, refs>, timers: Map<base, timeout> }
  const served = new Set() // absolute paths the codeboard-file:// protocol may serve

  const norm = (p) => {
    const s = String(p || '').trim()
    if (!s) throw new Error('File path is required')
    return path.resolve(s)
  }

  function checkAndEmit(abs) {
    let h
    try {
      h = fingerprintOf(abs)
    } catch {
      if (known.get(abs) !== null) {
        known.set(abs, null)
        emit({ type: 'missing', path: abs })
      }
      return
    }
    if (known.get(abs) === h) return
    const wasMissing = known.get(abs) === null
    known.set(abs, h)
    emit({ type: wasMissing ? 'restored' : 'changed', path: abs, hash: h })
  }

  function watch({ path: p }) {
    const abs = norm(p)
    const dir = path.dirname(abs)
    const base = path.basename(abs)
    let entry = dirWatchers.get(dir)
    if (!entry) {
      if (!fs.existsSync(dir)) return { ok: false, missing: true }
      entry = { watcher: null, files: new Map(), timers: new Map() }
      // Watch the folder, not the file: atomic saves (by us or by editors and agents) replace the file's inode.
      entry.watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
        const name = filename ? String(filename) : ''
        const targets = name ? (entry.files.has(name) ? [name] : []) : [...entry.files.keys()]
        for (const t of targets) {
          clearTimeout(entry.timers.get(t))
          const timer = setTimeout(() => {
            entry.timers.delete(t)
            checkAndEmit(path.join(dir, t))
          }, WATCH_DEBOUNCE_MS)
          timer.unref?.()
          entry.timers.set(t, timer)
        }
      })
      entry.watcher.on('error', () => {})
      dirWatchers.set(dir, entry)
    }
    served.add(abs)
    entry.files.set(base, (entry.files.get(base) || 0) + 1)
    if (!known.has(abs)) {
      try {
        known.set(abs, fingerprintOf(abs))
      } catch {
        known.set(abs, null)
      }
    }
    return { ok: true }
  }

  function unwatch({ path: p }) {
    const abs = norm(p)
    const dir = path.dirname(abs)
    const base = path.basename(abs)
    const entry = dirWatchers.get(dir)
    if (!entry) return { ok: true }
    const n = (entry.files.get(base) || 0) - 1
    if (n > 0) entry.files.set(base, n)
    else {
      entry.files.delete(base)
      clearTimeout(entry.timers.get(base))
      entry.timers.delete(base)
    }
    if (!entry.files.size) {
      entry.watcher.close()
      dirWatchers.delete(dir)
    }
    return { ok: true }
  }

  function stat({ path: p }) {
    const abs = norm(p)
    try {
      const s = fs.statSync(abs)
      return { exists: true, isFile: s.isFile(), size: s.size, mtimeMs: s.mtimeMs, path: abs }
    } catch {
      return { exists: false, path: abs }
    }
  }

  function read({ path: p, binary = false }) {
    const abs = norm(p)
    let buf
    try {
      buf = fs.readFileSync(abs)
    } catch (err) {
      if (err?.code === 'ENOENT') return { exists: false, path: abs }
      throw err
    }
    const hash = hashOf(buf)
    known.set(abs, hash)
    return binary ? { exists: true, path: abs, hash, base64: buf.toString('base64') } : { exists: true, path: abs, hash, text: buf.toString('utf8') }
  }

  function writeBuf(abs, buf, { exclusive = false } = {}) {
    const hash = hashOf(buf)
    const hadKnown = known.has(abs)
    const prevKnown = known.get(abs)
    // Record first, so the watcher event for this rename is recognised as our own save.
    known.set(abs, hash)
    try {
      if (exclusive) {
        try {
          createExclusive(abs, buf)
        } catch (err) {
          if (err?.code === 'EEXIST') throw new Error(`${path.basename(abs)} already exists`)
          throw err
        }
      } else {
        writeAtomic(abs, buf)
      }
    } catch (err) {
      if (hadKnown) known.set(abs, prevKnown)
      else known.delete(abs)
      throw err
    }
    return { path: abs, hash }
  }

  /**
   * Write a file atomically. A card saving its own edits doesn't need to hear about it; any other writer (board sync,
   * an agent's card_update) passes `notify` so the cards showing the file reload, or ask Reload / Keep mine.
   */
  function write({ path: p, text, base64, exclusive, notify }) {
    const abs = norm(p)
    const buf = typeof base64 === 'string' ? Buffer.from(base64, 'base64') : Buffer.from(String(text ?? ''), 'utf8')
    const res = writeBuf(abs, buf, { exclusive })
    if (notify) emit({ type: 'changed', path: abs, hash: res.hash })
    return res
  }

  function rename({ from, to }) {
    const src = norm(from)
    const dst = norm(to)
    if (src === dst) return { path: dst }
    // On a case-insensitive disk (macOS by default), "notes.md" → "Notes.md" finds the file itself at the new name.
    const sameFile = (() => {
      try {
        const a = fs.statSync(src)
        const b = fs.statSync(dst)
        return a.ino === b.ino && a.dev === b.dev
      } catch {
        return false
      }
    })()
    if (!sameFile && fs.existsSync(dst)) throw new Error(`${path.basename(dst)} already exists there`)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    moveFile(src, dst)
    if (known.has(src)) known.set(dst, known.get(src))
    // The old name is gone on purpose: don't report it as missing.
    known.set(src, null)
    return { path: dst }
  }

  async function openDialog({ title = 'Open file', extensions, defaultPath, multi = true } = {}) {
    if (!dialog) throw new Error('No dialog available')
    const res = await dialog.showOpenDialog({
      title,
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openFile', ...(multi ? ['multiSelections'] : [])],
      ...(Array.isArray(extensions) && extensions.length ? { filters: [{ name: 'Files Codeboard can open', extensions }, { name: 'All files', extensions: ['*'] }] } : {}),
    })
    return res.canceled ? [] : res.filePaths
  }

  /** Open the file in the app the system uses for it (the generic file card's button). */
  async function openPath({ path: p }) {
    if (!shell) throw new Error('No shell available')
    const err = await shell.openPath(norm(p))
    if (err) throw new Error(err)
    return true
  }

  async function saveDialog({ title = 'Save to project folder', defaultPath } = {}) {
    if (!dialog) throw new Error('No dialog available')
    const res = await dialog.showSaveDialog({ title, ...(defaultPath ? { defaultPath } : {}) })
    return res.canceled || !res.filePath ? null : res.filePath
  }

  function ensureFilesDir({ codebasePath }) {
    if (!codebasePath) throw new Error('Project has no folder')
    return ensureFilesTracked(norm(codebasePath))
  }

  /**
   * Move a file Codeboard created (inside a project's .codeboard/files/) to the Trash when its card is deleted.
   * Files anywhere else belong to the user and are never removed. CODEBOARD_TRASH_DIR redirects this in tests.
   */
  async function trash({ path: p }) {
    const abs = norm(p)
    if (!abs.split(path.sep).join('/').includes('/.codeboard/files/')) throw new Error('Only files in .codeboard/files/ can be trashed')
    if (!fs.existsSync(abs)) return { ok: true }
    const hadKnown = known.has(abs)
    const prevKnown = known.get(abs)
    known.set(abs, null) // gone on purpose: don't report it as missing
    try {
      const testTrash = (opts.env ?? process.env).CODEBOARD_TRASH_DIR
      if (testTrash) {
        fs.mkdirSync(testTrash, { recursive: true })
        moveFile(abs, path.join(testTrash, `${Date.now()}-${path.basename(abs)}`))
      } else {
        if (!shell) throw new Error('Not available')
        await shell.trashItem(abs)
      }
    } catch (err) {
      if (hadKnown) known.set(abs, prevKnown)
      else known.delete(abs)
      throw err
    }
    return { ok: true }
  }

  function reveal({ path: p }) {
    if (!shell) throw new Error('Not available')
    shell.showItemInFolder(norm(p))
    return { ok: true }
  }

  async function sheetRead({ path: p }) {
    const abs = norm(p)
    const { readSheet } = require('./sheet-io.cjs')
    const data = await readSheet(abs)
    known.set(abs, hashOf(fs.readFileSync(abs)))
    return { ...data, hash: known.get(abs) }
  }

  async function sheetWrite({ path: p, data }) {
    const abs = norm(p)
    const { sheetBytes } = require('./sheet-io.cjs')
    return writeBuf(abs, await sheetBytes(abs, data))
  }

  /**
   * Create a new file `<dir>/<stem>.<ext>`, or `<stem> 2.<ext>`, … if that name is taken (never overwrites).
   * Content: `text`, `base64`, or for kind "sheet" an empty .xlsx workbook.
   */
  async function createFile({ dir, stem, ext, text, base64, kind }) {
    const folder = norm(dir)
    const cleanStem = String(stem || 'Untitled').replace(/[\\/:*?"<>|]+/g, ' ').replace(/^\.+/, '').trim() || 'Untitled'
    const cleanExt = String(ext || '').replace(/[^a-z0-9]/gi, '').toLowerCase()
    let buf
    if (typeof base64 === 'string') buf = Buffer.from(base64, 'base64')
    else if (kind === 'sheet' && cleanExt === 'xlsx') buf = await require('./sheet-io.cjs').emptyWorkbookBytes()
    else buf = Buffer.from(String(text ?? ''), 'utf8')
    for (let n = 1; n < 1000; n++) {
      const abs = path.join(folder, `${cleanStem}${n === 1 ? '' : ` ${n}`}${cleanExt ? `.${cleanExt}` : ''}`)
      if (path.dirname(abs) !== folder) throw new Error('Invalid file name')
      try {
        createExclusive(abs, buf)
      } catch (err) {
        if (err?.code === 'EEXIST') continue
        throw err
      }
      known.set(abs, hashOf(buf))
      return { path: abs, hash: known.get(abs) }
    }
    throw new Error('Too many files with that name')
  }

  async function fileText({ path: p, offset, limit }) {
    return require('./file-text.cjs').readFileText(norm(p), { offset, limit })
  }

  /** codeboard-file://local/<encoded absolute path> → the file, for opened cards only. Video and audio stream by range. */
  function protocolResponse(url, rangeHeader) {
    try {
      const u = new URL(url)
      const abs = norm(decodeURIComponent(u.pathname.replace(/^\/+/, '/')))
      if (u.hostname !== 'local' || !served.has(abs)) return new Response('Not found', { status: 404 })
      const type = MIME[path.extname(abs).slice(1).toLowerCase()] || 'application/octet-stream'
      const headers = { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
      if (/^(video|audio)\//.test(type)) {
        const { Readable } = require('node:stream')
        const total = fs.statSync(abs).size
        const m = typeof rangeHeader === 'string' && /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
        if (m && (m[1] || m[2])) {
          const start = m[1] ? Number.parseInt(m[1], 10) : Math.max(0, total - Number.parseInt(m[2], 10))
          const end = m[1] && m[2] ? Math.min(total - 1, Number.parseInt(m[2], 10)) : total - 1
          if (!total || Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
            return new Response(null, { status: 416, headers: { 'content-range': `bytes */${total}` } })
          }
          return new Response(Readable.toWeb(fs.createReadStream(abs, { start, end })), {
            status: 206,
            headers: { ...headers, 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(end - start + 1) },
          })
        }
        return new Response(Readable.toWeb(fs.createReadStream(abs)), { headers: { ...headers, 'accept-ranges': 'bytes', 'content-length': String(total) } })
      }
      return new Response(fs.readFileSync(abs), { headers })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  }

  function closeAll() {
    for (const e of dirWatchers.values()) {
      for (const timer of e.timers.values()) clearTimeout(timer)
      e.timers.clear()
      e.watcher.close()
    }
    dirWatchers.clear()
  }

  return {
    stat,
    read,
    write,
    rename,
    watch,
    unwatch,
    openDialog,
    saveDialog,
    openPath,
    ensureFilesDir,
    reveal,
    trash,
    sheetRead,
    sheetWrite,
    createFile,
    fileText,
    protocolResponse,
    closeAll,
  }
}

/** Call before the app is ready. */
function registerFileScheme() {
  const { protocol } = require('electron')
  protocol.registerSchemesAsPrivileged([{ scheme: FILE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }])
}

function serveCardFiles(service) {
  const { ipcMain, protocol } = require('electron')
  protocol.handle(FILE_SCHEME, (request) => service.protocolResponse(request.url, request.headers?.get?.('range') ?? undefined))
  const OPS = new Set(['stat', 'read', 'write', 'rename', 'watch', 'unwatch', 'openDialog', 'saveDialog', 'openPath', 'ensureFilesDir', 'reveal', 'trash', 'sheetRead', 'sheetWrite', 'createFile', 'fileText'])
  ipcMain.handle('cardfiles', async (_event, op, args) => {
    try {
      if (!OPS.has(String(op))) throw new Error(`Unknown file op: ${op}`)
      const payload = args && typeof args === 'object' ? args : {}
      return { ok: true, value: await service[op](payload) }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
}

module.exports = { createCardFileService, registerFileScheme, serveCardFiles, ensureFilesTracked, writeAtomic, FILE_SCHEME }
