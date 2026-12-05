const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

test('electron/main.cjs uses the Codeboard data folder and adopts preview boards', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8')
  assert.match(src, /path\.join\(app\.getPath\('appData'\), 'Codeboard'\)/)
  assert.match(src, /adoptPreviewData\(/)
})

test('board storage writes, lists, reads, attaches assets, and deletes inside userData/boards', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeboard-board-store-'))
  const Module = require('node:module')
  const origLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: { getPath: () => tmp },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
        ipcMain: { handle: () => {} },
        shell: { openPath: () => {} },
      }
    }
    return origLoad.apply(this, arguments)
  }
  const boardModulePath = require.resolve('../electron/board.cjs')
  delete require.cache[boardModulePath]
  try {
    const { ops, readBoardAsset } = require('../electron/board.cjs')
    const projects = [{ id: 'life', name: 'Life', color: 'indigo', createdAt: 1, updatedAt: 1 }]
    ops.saveProjects({ projects })
    const sample = {
      version: 1,
      id: 'sample-board',
      projectId: 'life',
      name: 'Sample Board',
      elements: [{ id: 'n1', title: 'N1', body: 'Hello', x: 10, y: 20, width: 320, updatedAt: 1 }],
      questions: {},
      createdAt: 1,
      updatedAt: 2,
    }
    const saved = ops.save({ board: sample })
    assert.ok(saved.file.startsWith(path.join(tmp, 'boards', 'sample-board')))
    assert.deepEqual(ops.read({ id: 'sample-board' }), sample)

    const listed = ops.list()
    assert.equal(listed.projects.length, 1)
    assert.equal(listed.projects[0].id, 'life')
    assert.equal(listed.boards.length, 1)
    assert.equal(listed.boards[0].id, 'sample-board')
    assert.equal(listed.boards[0].projectId, 'life')
    assert.equal(listed.boards[0].elementCount, 1)

    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    const { filename } = ops.attachAsset({ boardId: 'sample-board', name: 'Shot 1.png', bytes: png })
    assert.equal(filename, 'shot-1.png')
    assert.deepEqual(readBoardAsset('sample-board', filename), png)

    ops.delete({ id: 'sample-board' })
    assert.equal(ops.read({ id: 'sample-board' }), null)

    // A project with a code folder keeps its boards in <folder>/.codeboard, ignored by Git.
    const repo = path.join(tmp, 'repo')
    fs.mkdirSync(repo)
    ops.save({ board: { ...sample, id: 'repo-board' } })
    ops.attachAsset({ boardId: 'repo-board', name: 'pic.png', bytes: png })
    assert.ok(fs.existsSync(path.join(tmp, 'boards', 'repo-board', 'board.json')), 'starts in app data')
    ops.saveProjects({ projects: [{ ...projects[0], codebasePath: repo }] })
    const inRepo = path.join(repo, '.codeboard', 'boards', 'repo-board')
    assert.ok(fs.existsSync(path.join(inRepo, 'board.json')), 'moved into the code folder when it is set')
    assert.ok(fs.existsSync(path.join(inRepo, 'assets', 'pic.png')), 'assets move with the board')
    assert.ok(!fs.existsSync(path.join(tmp, 'boards', 'repo-board')), 'old copy removed')
    assert.match(fs.readFileSync(path.join(repo, '.codeboard', '.gitignore'), 'utf8'), /^\*$/m)
    assert.deepEqual(readBoardAsset('repo-board', 'pic.png'), png)
    const saved2 = ops.save({ board: { ...sample, id: 'repo-board', name: 'Renamed' } })
    assert.ok(saved2.file.startsWith(inRepo))
    assert.equal(ops.list().boards.find((b) => b.id === 'repo-board').name, 'Renamed')

    // Unlinking the folder brings boards back to app data.
    ops.saveProjects({ projects })
    assert.ok(fs.existsSync(path.join(tmp, 'boards', 'repo-board', 'board.json')))
    assert.ok(!fs.existsSync(inRepo))
  } finally {
    Module._load = origLoad
    delete require.cache[boardModulePath]
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
