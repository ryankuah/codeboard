const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'codeboard-plan-'))
const load = Module._load
Module._load = (name, ...rest) => name === 'electron'
  ? { app: { getPath: () => data, once() {} }, BrowserWindow: { getAllWindows: () => [] }, ipcMain: { handle() {} }, protocol: {} }
  : load(name, ...rest)
const { ops } = require('../electron/plan.cjs')
const { assetResponse } = require('../electron/assets.cjs')
Module._load = load
test.after(() => fs.rmSync(data, { recursive: true, force: true }))

test('parallel proposals both apply unless one changed what the other needs', () => {
  const project = 'p'
  const lore = 'trees/lore/README.md'
  ops.init({ project, files: [{ path: lore, text: '# Lore' }, { path: 'trees/ui/README.md', text: '# UI' }] })
  const a = ops.prepareDraft({ project, message: 'a', work: 'a' })
  const b = ops.prepareDraft({ project, message: 'b', work: 'b' })
  const edit = (file, text) => [{ path: file, text }]
  const magic = edit('trees/lore/magic/README.md', '# Magic')
  assert.equal(ops.applyReview({ project, base: a.base, edits: magic, depends: [lore] }).status, 'applied')
  assert.equal(ops.applyReview({ project, base: a.base, edits: magic, depends: [lore] }).status, 'applied', 'applying twice is harmless')
  assert.equal(ops.applyReview({ project, base: b.base, edits: edit('trees/ui/menu/README.md', '# Menu'), depends: ['trees/ui/README.md'] }).status, 'applied')
  assert.deepEqual(ops.read({ project }).map(f => f.path).sort(), ['trees/lore/README.md', 'trees/lore/magic/README.md', 'trees/ui/README.md', 'trees/ui/menu/README.md'])
  ops.write({ project, path: lore, text: '# Legends' })
  assert.equal(ops.applyReview({ project, base: b.base, edits: edit('trees/ui/map/README.md', '# Map'), depends: [lore] }).status, 'stale')
  assert.equal(ops.applyReview({ project, base: b.base, edits: edit(lore, '# Myths'), depends: [] }).status, 'stale')
  assert.equal(fs.existsSync(path.join(data, 'plans/p/trees/ui/map')), false)
})

test('images and visuals move through drafts, reviews and snapshots by content', async () => {
  const project = 'q'
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 255])
  const readme = 'trees/ui/README.md'
  ops.init({ project, files: [{ path: readme, text: '# UI\n' }] })
  const dir = path.join(data, 'plans/q/trees/ui')
  ops.attach({ project, path: readme, before: '# UI\n', text: '# UI\n\n![Shot](shot.png)\n', files: [{ name: 'shot.png', bytes: new Uint8Array(png) }] })
  assert.deepEqual(fs.readFileSync(path.join(dir, 'shot.png')), png)
  assert.throws(() => ops.attach({ project, path: readme, before: '# UI\n', text: 'x', files: [{ name: 'b.png', bytes: new Uint8Array(png) }] }), /changed/)
  for (const name of ['../b.png', '.b.png', 'b.js']) {
    assert.throws(() => ops.attach({ project, path: readme, before: fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), text: 'x', files: [{ name, bytes: new Uint8Array(png) }] }), /Only images/)
  }
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored')
  fs.writeFileSync(path.join(dir, 'big.html'), 'x'.repeat(600 * 1024))
  const draft = ops.prepareDraft({ project, message: 'd', work: 'd' })
  const shot = draft.files.find(f => f.path === 'trees/ui/shot.png')
  assert.deepEqual(ops.read({ project }), draft.files, 'the saved plan and its snapshot agree')
  assert.deepEqual(draft.files.map(f => f.path).sort(), [readme, 'trees/ui/shot.png'])
  assert.deepEqual(fs.readFileSync(path.join(draft.dir, 'trees/ui/shot.png')), png)
  assert.deepEqual(ops.readDraft({ project, work: 'd' }), draft.files, 'an untouched draft has no edits')

  fs.writeFileSync(path.join(draft.dir, 'trees/ui/flow.html'), '<b>One</b>\r\n')
  const first = ops.readDraft({ project, work: 'd' }).find(f => f.path.endsWith('flow.html')).text
  fs.writeFileSync(path.join(draft.dir, 'trees/ui/flow.html'), '<b>Two</b>\r\n')
  const flow = ops.readDraft({ project, work: 'd' }).find(f => f.path.endsWith('flow.html')).text
  assert.notEqual(flow, first)
  // The draft folder does not outlive the app, but a proposal does.
  fs.rmSync(draft.dir, { recursive: true })
  const url = 'plan-asset://plan/q/' + flow + '/flow.html'
  const served = assetResponse(url)
  assert.match(await served.text(), /<b>Two<\/b>/)
  assert.match(served.headers.get('content-security-policy'), /default-src 'none'.*sandbox allow-scripts$/)
  for (const bad of [url.replace('/q/', '/..%2Fq/'), url.replace('flow.html', 'README.md'), 'plan-asset://plan/q/HEAD/flow.html']) assert.equal(assetResponse(bad).status, 404)
  const edits = [{ path: 'trees/ui/flow.html', text: flow }, { path: 'trees/ui/shot.png', text: null }]
  assert.throws(() => ops.applyReview({ project, base: draft.base, edits: [{ path: 'trees/ui/x.html', text: 'raw' }] }), /Invalid node content/)
  const inherited = ops.prepareDraft({ project, message: 'e', work: 'e', inherit: { base: draft.base, edits } })
  assert.equal(inherited.inherited, true)
  assert.equal(fs.readFileSync(path.join(inherited.dir, 'trees/ui/flow.html'), 'utf8'), '<b>Two</b>\r\n')
  assert.equal(ops.applyReview({ project, base: draft.base, edits }).status, 'applied')
  assert.equal(fs.readFileSync(path.join(dir, 'flow.html'), 'utf8'), '<b>Two</b>\r\n')
  assert.equal(fs.existsSync(path.join(dir, 'shot.png')), false)
  const base = ops.snapshot({ project, message: 's' })
  assert.deepEqual(ops.readAt({ project, commit: base }), ops.read({ project }))
  fs.writeFileSync(path.join(dir, 'flow.html'), 'edited elsewhere')
  assert.equal(ops.applyReview({ project, base, edits: [{ path: 'trees/ui/flow.html', text: first }] }).status, 'stale')

  // A crash halfway through applying puts the first file back.
  const current = ops.read({ project }).find(f => f.path.endsWith('flow.html')).text
  fs.writeFileSync(path.join(data, 'plans/q/.git/codeboard-applying.json'), JSON.stringify([{ path: 'trees/ui/flow.html', text: current, before: flow }]))
  ops.read({ project })
  assert.equal(fs.readFileSync(path.join(dir, 'flow.html'), 'utf8'), '<b>Two</b>\r\n')
  assert.equal(shot.text.length, 40)
})
