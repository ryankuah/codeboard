const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'codeboard-plan-'))
const load = Module._load
Module._load = (name, ...rest) => name === 'electron'
  ? { app: { getPath: () => data, once() {} }, BrowserWindow: { getAllWindows: () => [] }, ipcMain: { handle() {} } }
  : load(name, ...rest)
const { ops } = require('../electron/plan.cjs')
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
  assert.equal(ops.applyReview({ project, base: a.base, edits: magic, depends: [lore] }), 'applied')
  assert.equal(ops.applyReview({ project, base: a.base, edits: magic, depends: [lore] }), 'applied', 'applying twice is harmless')
  assert.equal(ops.applyReview({ project, base: b.base, edits: edit('trees/ui/menu/README.md', '# Menu'), depends: ['trees/ui/README.md'] }), 'applied')
  assert.deepEqual(ops.read({ project }).map(f => f.path).sort(), ['trees/lore/README.md', 'trees/lore/magic/README.md', 'trees/ui/README.md', 'trees/ui/menu/README.md'])
  ops.write({ project, path: lore, text: '# Legends' })
  assert.equal(ops.applyReview({ project, base: b.base, edits: edit('trees/ui/map/README.md', '# Map'), depends: [lore] }), 'stale')
  assert.equal(ops.applyReview({ project, base: b.base, edits: edit(lore, '# Myths'), depends: [] }), 'stale')
  assert.equal(fs.existsSync(path.join(data, 'plans/p/trees/ui/map')), false)
})
