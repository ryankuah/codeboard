// Each project's plan is a folder in the app's data folder (plans/<project id>), with its own git
// history. Agents read and edit it like code; the app reads it, watches it, and snapshots it around
// every lead turn so a turn's changes can be listed (and undone when the lead asked instead).
const { app, BrowserWindow, ipcMain } = require('electron')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const plansDir = () => path.join(app.getPath('userData'), 'plans')
const SAFE_ID = /^[\w-]{1,80}$/
function dirOf(project) {
  if (!SAFE_ID.test(String(project))) throw new Error('Bad project id')
  return path.join(plansDir(), project)
}
/** A path inside one project's plan, or an error. */
function inside(project, rel) {
  const root = dirOf(project)
  const target = path.resolve(root, String(rel || '').replace(/^\/+/, ''))
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error('That path is outside the plan')
  if (target.split(path.sep).includes('.git')) throw new Error('That path is inside the plan’s history')
  return target
}
// The plan's history is its own repository, committed as the app (never as you).
const gitRaw = (dir, ...args) =>
  execFileSync('git', ['-c', 'user.name=Codeboard', '-c', 'user.email=plan@codeboard.local', '-c', 'commit.gpgsign=false', '-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  })
const git = (dir, ...args) => gitRaw(dir, ...args).trim()

function readTree(root) {
  const out = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.isFile() && e.name.toLowerCase() === 'readme.md') out.push({ path: path.relative(root, full).split(path.sep).join('/'), text: fs.readFileSync(full, 'utf8') })
    }
  }
  if (fs.existsSync(root)) walk(root)
  return out
}

const prepared = new Map()
let sessionDrafts
function draftDir(project, work) {
  if (work !== undefined) {
    if (!SAFE_ID.test(work)) throw new Error('Bad planner work id')
    if (!sessionDrafts) {
      sessionDrafts = fs.mkdtempSync(path.join(app.getPath('temp'), 'codeboard-workers-'))
      app.once('will-quit', () => fs.rmSync(sessionDrafts, { recursive: true, force: true }))
    }
    return path.join(sessionDrafts, path.basename(dirOf(project)), work)
  }
  return path.join(app.getPath('userData'), 'planner-drafts', path.basename(dirOf(project)))
}
const indexFiles = files => new Map(files.map(f => [f.path, f.text]))
const sameFiles = (a, b) => a.size === b.size && [...a].every(([key, value]) => b.get(key) === value)

// Keep the review recoverable even if the app closes between two node writes.
const journalOf = project => path.join(dirOf(project), '.git', 'codeboard-applying.json')
function replaceText(file, text) {
  if (text === null) { fs.rmSync(file, { force: true }); return }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = path.join(path.dirname(file), '.codeboard-' + require('node:crypto').randomUUID())
  try {
    fs.writeFileSync(temp, text)
    fs.renameSync(temp, file)
  } finally { fs.rmSync(temp, { force: true }) }
}
function recoverReview(project) {
  const journal = journalOf(project)
  if (!fs.existsSync(journal)) return
  for (const edit of JSON.parse(fs.readFileSync(journal, 'utf8'))) {
    const file = inside(project, edit.path)
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
    if (current === edit.text) replaceText(file, edit.before)
  }
  fs.unlinkSync(journal)
}

const ops = {
  /** Make the folder (and its history) if it isn't there. `files` seeds an empty folder. Returns its path. */
  init({ project, files }) {
    const dir = dirOf(project)
    fs.mkdirSync(dir, { recursive: true })
    if (!fs.existsSync(path.join(dir, '.git'))) git(dir, 'init', '-q')
    if (Array.isArray(files) && !readTree(dir).length) {
      for (const f of files) {
        const at = inside(project, f.path)
        fs.mkdirSync(path.dirname(at), { recursive: true })
        fs.writeFileSync(at, String(f.text))
      }
      ops.snapshot({ project, message: 'Start the plan' })
    }
    return { dir }
  },
  read({ project }) {
    recoverReview(project)
    return readTree(dirOf(project))
  },
  write({ project, path: rel, text, bytes }) {
    const at = inside(project, rel)
    fs.mkdirSync(path.dirname(at), { recursive: true })
    if (bytes) fs.writeFileSync(at, Buffer.from(bytes))
    else fs.writeFileSync(at, String(text ?? ''))
    return { path: path.relative(dirOf(project), at).split(path.sep).join('/') }
  },
  /** Commit whatever is there now. Returns the commit to come back to. */
  snapshot({ project, message }) {
    const dir = dirOf(project)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '--allow-empty', '-m', String(message || 'Snapshot').slice(0, 200))
    return git(dir, 'rev-parse', 'HEAD')
  },
  /** The node files as they were at a snapshot. */
  readAt({ project, commit }) {
    const dir = dirOf(project)
    if (!/^[0-9a-f]{7,40}$/.test(String(commit))) throw new Error('Bad snapshot')
    const names = gitRaw(dir, 'ls-tree', '-rz', '--name-only', commit)
      .split('\0')
      .filter((n) => /(^|\/)README\.md$/i.test(n) && !n.split('/').some((s) => s.startsWith('.')))
    return names.map((n) => ({ path: n, text: gitRaw(dir, 'show', `${commit}:${n}`) }))
  },
  prepareDraft({ project, message, work, inherit, round = 1 }) {
    const dir = draftDir(project, work)
    const previous = prepared.get(dir)
    if (work && previous?.round === round) {
      return { base: previous.base, inherited: previous.inherited, dir, files: ops.readAt({ project, commit: previous.base }) }
    }
    recoverReview(project)
    const base = ops.snapshot({ project, message })
    const files = ops.readAt({ project, commit: base })
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true })
    for (const f of files) {
      const at = path.join(dir, f.path)
      fs.mkdirSync(path.dirname(at), { recursive: true })
      fs.writeFileSync(at, f.text)
    }
    const inherited = !!inherit && /^[0-9a-f]{7,40}$/.test(inherit.base) && git(dirOf(project), 'rev-parse', base + '^{tree}') === git(dirOf(project), 'rev-parse', inherit.base + '^{tree}')
    if (inherited) {
      for (const edit of inherit.edits) {
        const target = path.join(dir, path.relative(dirOf(project), inside(project, edit.path)))
        replaceText(target, edit.text)
      }
    }
    if (work) prepared.set(dir, { round, base, inherited })
    return { base, dir, files, inherited }
  },
  readDraft({ project, work }) {
    return readTree(draftDir(project, work))
  },
  applyReview({ project, base, edits }) {
    const baseline = indexFiles(ops.readAt({ project, commit: base }))
    const expected = new Map(baseline)
    for (const edit of edits) {
      const parts = edit.path.split('/')
      if (parts.pop()?.toLowerCase() !== 'readme.md' || parts.some(p => !p || p.startsWith('.') || p.includes('\\'))) throw new Error('Invalid node path')
      inside(project, edit.path)
      if (edit.text === null) expected.delete(edit.path)
      else if (typeof edit.text === 'string') expected.set(edit.path, edit.text)
      else throw new Error('Invalid node content')
    }
    const current = indexFiles(ops.read({ project }))
    if (sameFiles(current, expected)) return 'applied'
    if (!sameFiles(current, baseline)) return 'stale'
    const journal = journalOf(project)
    replaceText(journal, JSON.stringify(edits.map(edit => ({ ...edit, before: current.get(edit.path) ?? null }))))
    try {
      for (const edit of edits) replaceText(inside(project, edit.path), edit.text)
      ops.snapshot({ project, message: 'Apply reviewed plan' })
      fs.unlinkSync(journal)
    } catch (error) {
      recoverReview(project)
      throw error
    }
    return 'applied'
  },
  /** Put the folder back the way it was at a snapshot (used when the lead asked instead of changing it). */
  restore({ project, commit }) {
    const dir = dirOf(project)
    if (!/^[0-9a-f]{7,40}$/.test(String(commit))) throw new Error('Bad snapshot')
    git(dir, 'read-tree', '--reset', '-u', commit)
    git(dir, 'clean', '-qfd')
    return true
  },
}

let watchers = new Map()
function watch(project) {
  if (watchers.has(project)) return
  const dir = dirOf(project)
  if (!fs.existsSync(dir)) return
  let timer
  try {
    const w = fs.watch(dir, { recursive: true }, (_e, name) => {
      if (name && String(name).split(/[\\/]/).some((s) => s.startsWith('.'))) return
      clearTimeout(timer)
      timer = setTimeout(() => {
        for (const win of BrowserWindow.getAllWindows()) win.webContents.send('plan:changed', project)
      }, 150)
    })
    watchers.set(project, w)
  } catch {
    /* no watching on this file system; the app still reloads after each turn */
  }
}

function servePlan() {
  ipcMain.handle('plan', async (_event, op, args = {}) => {
    try {
      if (op === 'watch') {
        watch(args.project)
        return { ok: true }
      }
      const fn = ops[op]
      if (!Object.hasOwn(ops, op)) return { ok: false, error: 'Unknown operation ' + op }
      const value = fn(args)
      if (op === 'init') watch(args.project)
      return { ok: true, value }
    } catch (e) {
      return { ok: false, error: e?.stderr?.toString?.().trim() || e?.message || String(e) }
    }
  })
}

module.exports = { servePlan, plansDir, inside, ops }
