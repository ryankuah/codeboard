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
const git = (dir, ...args) =>
  execFileSync('git', ['-c', 'user.name=Codeboard', '-c', 'user.email=plan@codeboard.local', '-c', 'commit.gpgsign=false', '-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).trim()

function readTree(root) {
  const out = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.name.toLowerCase() === 'readme.md') out.push({ path: path.relative(root, full).split(path.sep).join('/'), text: fs.readFileSync(full, 'utf8') })
    }
  }
  if (fs.existsSync(root)) walk(root)
  return out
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
    try {
      git(dir, 'commit', '-q', '--allow-empty', '-m', String(message || 'Snapshot').slice(0, 200))
    } catch {
      /* nothing to commit on a brand-new repo */
    }
    return git(dir, 'rev-parse', 'HEAD')
  },
  /** The node files as they were at a snapshot. */
  readAt({ project, commit }) {
    const dir = dirOf(project)
    if (!/^[0-9a-f]{7,40}$/.test(String(commit))) throw new Error('Bad snapshot')
    const names = git(dir, 'ls-tree', '-r', '--name-only', commit)
      .split('\n')
      .filter((n) => /(^|\/)README\.md$/i.test(n) && !n.split('/').some((s) => s.startsWith('.')))
    return names.map((n) => ({ path: n, text: git(dir, 'show', `${commit}:${n}`) }))
  },
  /** Put the folder back the way it was at a snapshot (used when the lead asked instead of changing it). */
  restore({ project, commit }) {
    const dir = dirOf(project)
    if (!/^[0-9a-f]{7,40}$/.test(String(commit))) throw new Error('Bad snapshot')
    git(dir, 'checkout', '-q', commit, '--', '.')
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
      if (op === 'dir') return { ok: true, value: dirOf(args.project) }
      const fn = ops[op]
      if (!fn) return { ok: false, error: 'Unknown operation ' + op }
      const value = fn(args)
      if (op === 'init') watch(args.project)
      return { ok: true, value }
    } catch (e) {
      return { ok: false, error: e?.stderr?.toString?.().trim() || e?.message || String(e) }
    }
  })
}

module.exports = { servePlan, plansDir, inside, ops }
