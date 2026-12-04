// A project's plan is the .codeboard folder of the code it describes, or for a project with no linked
// folder, plans/<project id> in the app's data folder. Its history is a git repository the app keeps in
// plans/<project id>/.git either way, so snapshots never touch the code's own history. Planner turns work in
// draft copies; the app reads the plan, watches it, and snapshots it before each turn so a proposal can be
// checked against what it started from.
const { app, BrowserWindow, ipcMain } = require('electron')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const plansDir = () => path.join(app.getPath('userData'), 'plans')
const SAFE_ID = /^[\w-]{1,80}$/
/** Project folders linked to a plan, by project id, in projects.json in the app's data folder. */
const linksFile = () => path.join(app.getPath('userData'), 'projects.json')
function folderOf(project) {
  let links
  try { links = JSON.parse(fs.readFileSync(linksFile(), 'utf8')) } catch { return undefined }
  const folder = links?.[project]
  return typeof folder === 'string' && path.isAbsolute(folder) ? folder : undefined
}
/** Where the app keeps a plan's history (its .git folder). */
function historyOf(project) {
  if (!SAFE_ID.test(String(project))) throw new Error('Bad project id')
  return path.join(plansDir(), project)
}
function dirOf(project) {
  const history = historyOf(project)
  const folder = folderOf(project)
  return folder ? path.join(folder, '.codeboard') : history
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
// Files a proposal adds exist only as loose objects until it is applied, so nothing may prune them.
const gitArgs = (project, args) => ['-c', 'user.name=Codeboard', '-c', 'user.email=plan@codeboard.local', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'gc.pruneExpire=never',
  '--git-dir', path.join(historyOf(project), '.git'), '--work-tree', dirOf(project), ...args]
const gitRaw = (project, ...args) =>
  execFileSync('git', gitArgs(project, args), {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  })
const git = (project, ...args) => gitRaw(project, ...args).trim()

// ─── Images and HTML visuals beside a node's README ─────────────────────────
// A README travels as its text. These files travel as the id of their content in the plan's repository.
const ASSET = /\.(png|jpe?g|gif|webp|avif|svg|html)$/i
const ASSET_ID = /^[0-9a-f]{40,64}$/
const MAX_IMAGE = 10 * 1024 * 1024
const MAX_VISUAL = 512 * 1024
const isAsset = (name) => ASSET.test(name) && !/[\n"]/.test(name)
const fitsAsset = (name, size) => size > 0 && size <= (/\.html$/i.test(name) ? MAX_VISUAL : MAX_IMAGE)
const blob = (project, id) => {
  if (!ASSET_ID.test(String(id))) throw new Error('Bad file id')
  return execFileSync('git', gitArgs(project, ['cat-file', 'blob', id]), { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MAX_IMAGE + 1024 })
}
const contentOf = (project, rel, text) => (isAsset(rel) ? blob(project, text) : text)

const known = new Map()
/** Content ids for files on disk, storing any the repository has not seen. */
function assetIds(project, files) {
  const fresh = files.filter((file) => {
    const s = fs.statSync(file, { throwIfNoEntry: false })
    const stamp = s && [s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':')
    if (stamp && known.get(file)?.stamp === stamp) return false
    known.delete(file)
    if (stamp) known.set(file, { stamp })
    return !!stamp
  })
  if (fresh.length) {
    try {
      const ids = execFileSync('git', gitArgs(project, ['hash-object', '-w', '--no-filters', '--stdin-paths']), {
        input: fresh.join('\n') + '\n', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      }).trim().split('\n')
      fresh.forEach((file, i) => { known.get(file).id = ids[i] })
    } catch (error) {
      for (const file of fresh) known.delete(file)
      throw error
    }
  }
  return new Map(files.flatMap((file) => (known.get(file)?.id ? [[file, known.get(file).id]] : [])))
}

/** Every node file and the images and visuals beside them. */
function readTree(root, project) {
  const out = []
  const assets = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.isFile() && e.name.toLowerCase() === 'readme.md') out.push({ path: path.relative(root, full).split(path.sep).join('/'), text: fs.readFileSync(full, 'utf8') })
      else if (e.isFile() && isAsset(e.name) && fitsAsset(e.name, fs.statSync(full, { throwIfNoEntry: false })?.size ?? 0)) assets.push(full)
    }
  }
  if (fs.existsSync(root)) walk(root)
  for (const [full, id] of assetIds(project, assets)) out.push({ path: path.relative(root, full).split(path.sep).join('/'), text: id })
  return out
}

// ─── What has been built ────────────────────────────────────────────────────
// A linked plan records in implemented.json, beside its nodes, the git content id each node's README had when
// the code for it was built. It is committed with the code, so the commit that builds a node marks it built.
const IMPLEMENTED = 'implemented.json'
/** The git content id of a file, as `git hash-object` gives it. */
const contentId = (bytes) => require('node:crypto').createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
function builtIn(dir) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(dir, IMPLEMENTED), 'utf8'))
    if (!record || typeof record !== 'object' || Array.isArray(record)) return {}
    return Object.fromEntries(Object.entries(record).filter(([, id]) => typeof id === 'string'))
  } catch {
    return {}
  }
}
/** Each node's README content id, by node id. */
function readmeIds(dir) {
  const out = {}
  const walk = (at) => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue
      const full = path.join(at, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.isFile() && e.name.toLowerCase() === 'readme.md') out[path.relative(dir, at).split(path.sep).join('/') || '.'] = contentId(fs.readFileSync(full))
    }
  }
  if (fs.existsSync(dir)) walk(dir)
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
    return path.join(sessionDrafts, path.basename(historyOf(project)), work)
  }
  return path.join(app.getPath('userData'), 'planner-drafts', path.basename(historyOf(project)))
}
const indexFiles = files => new Map(files.map(f => [f.path, f.text]))

// Keep the review recoverable even if the app closes between two node writes.
const journalOf = project => path.join(historyOf(project), '.git', 'codeboard-applying.json')
function replaceFile(file, text) {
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
    const current = !fs.existsSync(file) ? null : isAsset(edit.path) ? assetIds(project, [file]).get(file) : fs.readFileSync(file, 'utf8')
    if (current === edit.text) replaceFile(file, edit.before === null ? null : contentOf(project, edit.path, edit.before))
  }
  fs.unlinkSync(journal)
}

const ops = {
  /** Make the folder (and its history) if it isn't there. `files` seeds an empty folder. Returns its path. */
  init({ project, files }) {
    const dir = dirOf(project)
    fs.mkdirSync(dir, { recursive: true })
    const history = historyOf(project)
    if (!fs.existsSync(path.join(history, '.git'))) {
      fs.mkdirSync(history, { recursive: true })
      execFileSync('git', ['init', '-q', history], { stdio: ['ignore', 'pipe', 'pipe'] })
    }
    if (Array.isArray(files) && !readTree(dir, project).length) {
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
    return readTree(dirOf(project), project)
  },
  write({ project, path: rel, text }) {
    const at = inside(project, rel)
    fs.mkdirSync(path.dirname(at), { recursive: true })
    fs.writeFileSync(at, String(text ?? ''))
    return { path: path.relative(dirOf(project), at).split(path.sep).join('/') }
  },
  /** Put new files beside a node and show them on it, unless its README changed since `before` was read. */
  attach({ project, path: rel, before, text, files }) {
    const readme = inside(project, rel)
    if (!/(^|[/\\])readme\.md$/i.test(readme) || !fs.existsSync(readme) || fs.readFileSync(readme, 'utf8') !== before) throw new Error('This node changed. Add the file again.')
    const added = files.map(({ name, bytes }) => {
      if (path.basename(name) !== name || name.startsWith('.') || !isAsset(name)) throw new Error('Only images and HTML files can be added')
      if (!fitsAsset(name, bytes.byteLength)) throw new Error(/\.html$/i.test(name) ? 'HTML files can be up to 512 KB' : 'Images can be up to 10 MB')
      const at = path.join(path.dirname(readme), name)
      if (fs.existsSync(at)) throw new Error(name + ' is already there')
      return { at, bytes: Buffer.from(bytes) }
    })
    try {
      for (const { at, bytes } of added) fs.writeFileSync(at, bytes, { flag: 'wx' })
      replaceFile(readme, String(text))
    } catch (error) {
      for (const { at } of added) fs.rmSync(at, { force: true })
      throw error
    }
    ops.snapshot({ project, message: 'Add ' + files.map((f) => f.name).join(', ') })
    return true
  },
  /**
   * Edits made by hand: write or remove several node files together, unless one changed since it was read
   * (`before` is its text then, or null for a file that should not exist yet).
   */
  edit({ project, changes, message }) {
    const checked = changes.map(({ path: rel, before, text }) => {
      const parts = String(rel).split('/')
      const name = parts.at(-1)
      if ((name.toLowerCase() !== 'readme.md' && !(text === null && isAsset(name))) || parts.some(p => !p || p.startsWith('.') || p.includes('\\'))) throw new Error('Invalid node path')
      const at = inside(project, rel)
      const current = fs.existsSync(at) ? (isAsset(name) ? assetIds(project, [at]).get(at) : fs.readFileSync(at, 'utf8')) : null
      if (current !== before) throw new Error('This node changed. Try again.')
      return { at, text }
    })
    for (const { at, text } of checked) replaceFile(at, text === null ? null : String(text))
    ops.snapshot({ project, message: message || 'Edit the plan' })
    return true
  },
  /** The linked folder, what was built (README content id by node) and what each README is now. */
  implementation({ project }) {
    const folder = folderOf(project)
    if (!folder) return { built: {}, current: {} }
    const dir = dirOf(project)
    return { folder, built: builtIn(dir), current: readmeIds(dir) }
  },
  /** Record nodes as built as they read now, or with `built: false` as not built. Nodes that are gone are dropped. */
  markImplemented({ project, nodes, built = true }) {
    if (!folderOf(project)) throw new Error('Link this project to a folder first')
    const dir = dirOf(project)
    const current = readmeIds(dir)
    const record = builtIn(dir)
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (built && Object.hasOwn(current, node)) record[node] = current[node]
      else delete record[node]
    }
    const kept = Object.keys(record).filter(node => Object.hasOwn(current, node)).sort()
    replaceFile(path.join(dir, IMPLEMENTED), JSON.stringify(Object.fromEntries(kept.map(node => [node, record[node]])), null, 2) + '\n')
    return ops.implementation({ project })
  },
  /** Commit whatever is there now. Returns the commit to come back to. */
  snapshot({ project, message }) {
    git(project, 'add', '-A')
    git(project, 'commit', '-q', '--allow-empty', '-m', String(message || 'Snapshot').slice(0, 200))
    return git(project, 'rev-parse', 'HEAD')
  },
  /** The node files as they were at a snapshot. */
  readAt({ project, commit }) {
    if (!/^[0-9a-f]{7,40}$/.test(String(commit))) throw new Error('Bad snapshot')
    return gitRaw(project, 'ls-tree', '-rlz', commit).split('\0').flatMap((row) => {
      const [, mode, id, size, name] = /^(\d+) \w+ ([0-9a-f]+) +(\S+)\t([\s\S]+)$/.exec(row) ?? []
      if (!name || name.split('/').some((s) => s.startsWith('.'))) return []
      if (/(^|\/)README\.md$/i.test(name)) return [{ path: name, text: gitRaw(project, 'show', `${commit}:${name}`) }]
      return mode.startsWith('100') && isAsset(name) && fitsAsset(name, Number(size)) ? [{ path: name, text: id }] : []
    })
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
      fs.writeFileSync(at, contentOf(project, f.path, f.text))
    }
    const inherited = !!inherit && /^[0-9a-f]{7,40}$/.test(inherit.base) && git(project, 'rev-parse', base + '^{tree}') === git(project, 'rev-parse', inherit.base + '^{tree}')
    if (inherited) {
      for (const edit of inherit.edits) {
        const target = path.join(dir, path.relative(dirOf(project), inside(project, edit.path)))
        replaceFile(target, edit.text === null ? null : contentOf(project, edit.path, edit.text))
      }
    }
    if (work) prepared.set(dir, { round, base, inherited })
    return { base, dir, files, inherited }
  },
  readDraft({ project, work }) {
    return readTree(draftDir(project, work), project)
  },
  applyReview({ project, base, edits, depends = [] }) {
    const baseline = indexFiles(ops.readAt({ project, commit: base }))
    for (const edit of edits) {
      const parts = edit.path.split('/')
      const name = parts.at(-1)
      const asset = isAsset(name)
      if ((name.toLowerCase() !== 'readme.md' && !asset) || parts.some(p => !p || p.startsWith('.') || p.includes('\\'))) throw new Error('Invalid node path')
      inside(project, edit.path)
      if (edit.text !== null && (typeof edit.text !== 'string' || (asset && !ASSET_ID.test(edit.text)))) throw new Error('Invalid node content')
    }
    const current = indexFiles(ops.read({ project }))
    // The snapshot after applying is the proposal's new base, so the rest of it can be accepted later.
    if (edits.every(edit => (current.get(edit.path) ?? null) === edit.text)) return { status: 'applied', base: ops.snapshot({ project, message: 'Apply reviewed plan' }) }
    if ([...edits.map(edit => edit.path), ...depends].some(p => current.get(p) !== baseline.get(p))) return { status: 'stale' }
    const journal = journalOf(project)
    replaceFile(journal, JSON.stringify(edits.map(edit => ({ ...edit, before: current.get(edit.path) ?? null }))))
    let after
    try {
      for (const edit of edits) replaceFile(inside(project, edit.path), edit.text === null ? null : contentOf(project, edit.path, edit.text))
      after = ops.snapshot({ project, message: 'Apply reviewed plan' })
      fs.unlinkSync(journal)
    } catch (error) {
      recoverReview(project)
      throw error
    }
    return { status: 'applied', base: after }
  },
}

let watchers = new Map()
function watch(project) {
  if (watchers.has(project)) return
  const dir = dirOf(project)
  // A linked project's plan folder may not be there until its first node, but it is watched from the start.
  if (folderOf(project) && fs.existsSync(folderOf(project))) fs.mkdirSync(dir, { recursive: true })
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

module.exports = { servePlan, plansDir, inside, ops, blob, isAsset, contentId }
