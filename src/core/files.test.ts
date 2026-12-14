// File-backed cards: paths, the extension → card type registry, migration of board bodies into files, the watcher's
// reload-vs-conflict rule, Office file locks, and how agents are pointed at a file.
import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { delegateTask } from './tasks.ts'
import { addCard, addThread, createThreadSubcard, forkThread, sendMessage, updateCardContent } from './board.ts'
import { cardKindForFile, getCardCore, openableExtensions } from './cards.ts'
import type { Connection } from './connections.ts'
import {
  cardAbsPath,
  decideExternalChange,
  dirName,
  docFileFormat,
  extOf,
  fileLockOf,
  findCardForFile,
  pendingFileSyncs,
  renamedFilePath,
  resolveFilePath,
  settleFileSync,
  slugForFile,
  titleFromPath,
  toStoredPath,
} from './files.ts'
import type { Board } from './model.ts'
import { cardOf, emptyBoard, normalizeBoard, threadPropsOf } from './model.ts'
import { formatUserTurnMessage } from './prompts.ts'
import { Runner } from './runner.ts'
import type { AgentApi, AgentEvent } from './runner.ts'

const REPO = '/Users/me/repo'

test('paths: stored relative inside the project folder, absolute outside it; titles and renames follow the file name', () => {
  assert.equal(toStoredPath(REPO, '/Users/me/repo/.codeboard/files/Plan.md'), '.codeboard/files/Plan.md')
  assert.equal(toStoredPath(REPO, '/Users/me/Desktop/notes.md'), '/Users/me/Desktop/notes.md')
  assert.equal(toStoredPath(REPO, '/Users/me/repository/x.md'), '/Users/me/repository/x.md', 'a sibling folder with the same prefix stays absolute')
  assert.equal(toStoredPath(undefined, '/a/b.md'), '/a/b.md')
  assert.equal(resolveFilePath(REPO, '.codeboard/files/Plan.md'), '/Users/me/repo/.codeboard/files/Plan.md')
  assert.equal(resolveFilePath(REPO, '/elsewhere/a.md'), '/elsewhere/a.md')
  assert.equal(extOf('/a/Report.Final.DOCX'), 'docx')
  assert.equal(extOf('/a/.gitignore'), '', 'a dotfile has no extension')
  assert.equal(titleFromPath('/a/Q3 budget.xlsx'), 'Q3 budget')
  assert.equal(renamedFilePath('.codeboard/files/Untitled doc.md', 'Launch plan'), '.codeboard/files/Launch plan.md')
  assert.equal(renamedFilePath('/abs/dir/a.txt', 'b'), '/abs/dir/b.txt')
  assert.equal(dirName('/a.txt'), '/')
  assert.equal(renamedFilePath('/a.txt', 'b'), '/b.txt')
  assert.equal(slugForFile('a/b: c?'), 'a b c')
  assert.equal(slugForFile('   '), 'Untitled')
  assert.equal(docFileFormat('/a/notes.txt'), 'text')
  assert.equal(docFileFormat('/a/notes.md'), 'markdown')
})

test('the card registry picks the card type from the extension, one entry per format', () => {
  assert.equal(cardKindForFile('/a/notes.md'), 'doc')
  assert.equal(cardKindForFile('/a/notes.TXT'), 'doc')
  assert.equal(cardKindForFile('/a/app.tsx'), 'code')
  assert.equal(cardKindForFile('/a/data.json'), 'code')
  assert.equal(cardKindForFile('/a/page.html'), 'code', 'an opened .html file is edited as code, not run as a widget')
  assert.equal(cardKindForFile('/a/paper.pdf'), 'pdf')
  assert.equal(cardKindForFile('/a/budget.xlsx'), 'sheet')
  assert.equal(cardKindForFile('/a/export.csv'), 'sheet')
  assert.equal(cardKindForFile('/a/contract.docx'), 'docx')
  assert.equal(cardKindForFile('/a/deck.pptx'), 'slides')
  assert.equal(cardKindForFile('/a/photo.heic'), undefined)
  assert.equal(cardKindForFile('/a/Makefile'), undefined)
  for (const ext of ['md', 'ts', 'pdf', 'xlsx', 'csv', 'docx', 'pptx']) assert.ok(openableExtensions().includes(ext), `Open file… offers .${ext}`)
  assert.equal(getCardCore('sheet').files?.lockable, true, 'binary Office files lock while an agent edits them')
  assert.equal(getCardCore('doc').files?.lockable, undefined, 'text files merge, so they are not locked')
  assert.equal(getCardCore('slides').files?.readOnly, true, 'slides are a preview only')
  assert.equal(getCardCore('doc').files?.newExtension, 'md')
  assert.equal(getCardCore('sheet').files?.newExtension, 'xlsx')
})

test('opening a file that already has a card finds that card (relative or absolute), but not an archived one', () => {
  let b = emptyBoard('p')
  const a = addCard(b, { kind: 'doc', title: 'Plan', props: { file: '.codeboard/files/Plan.md' }, x: 0, y: 0 })
  b = a.board
  const c = addCard(b, { kind: 'pdf', title: 'Paper', props: { file: '/Users/me/Desktop/Paper.pdf' }, x: 0, y: 0 })
  b = c.board
  assert.equal(findCardForFile(b, REPO, '/Users/me/repo/.codeboard/files/Plan.md')?.id, a.id)
  assert.equal(findCardForFile(b, REPO, '/Users/me/Desktop/Paper.pdf')?.id, c.id)
  assert.equal(findCardForFile(b, REPO, '/Users/me/Desktop/Other.pdf'), undefined)
  b = { ...b, cards: b.cards.map((x) => (x.id === c.id ? { ...x, archived: true } : x)) }
  assert.equal(findCardForFile(b, REPO, '/Users/me/Desktop/Paper.pdf'), undefined)
  assert.equal(cardAbsPath(cardOf(b, a.id), REPO), '/Users/me/repo/.codeboard/files/Plan.md')
})

test('a file-backed doc keeps only its path; board bodies are written out to files and then cleared', () => {
  let b = emptyBoard('p')
  // A doc from an older board: its text is in board.json.
  const legacy = addCard(b, { kind: 'doc', title: 'Old notes', body: '# Old notes\n\nHello **world**', x: 0, y: 0 })
  b = legacy.board
  assert.match(cardOf(b, legacy.id)!.body, /<strong>world<\/strong>/, 'legacy docs are normalized to HTML')
  // An opened file: no body at all.
  const opened = addCard(b, { kind: 'doc', title: 'Plan', props: { file: '.codeboard/files/Plan.md' }, x: 0, y: 0 })
  b = opened.board
  assert.equal(cardOf(b, opened.id)!.body, '')
  assert.equal(cardOf(b, opened.id)!.format, undefined)
  // A title-only update on a bodiless file-backed doc does not stamp format: 'html'.
  const renamed = updateCardContent(b, opened.id, { title: 'Plan v2' }).board
  assert.equal(cardOf(renamed, opened.id)!.title, 'Plan v2')
  assert.equal(cardOf(renamed, opened.id)!.format, undefined)
  // An HTML element created with source: the body is its pending index.html.
  const el = addCard(b, { kind: 'html', title: 'Widget', body: '<p>hi</p>', x: 0, y: 0 })
  b = el.board

  assert.deepEqual(
    pendingFileSyncs(b, { docsToFiles: true }).map((s) => [s.type, s.cardId]),
    [
      ['create-doc', legacy.id],
      ['write-html', el.id],
    ],
  )
  assert.deepEqual(
    pendingFileSyncs(b, { docsToFiles: false }).map((s) => s.type),
    ['write-html'],
    'projects without a folder keep docs in board.json',
  )

  // The legacy doc got its file: board.json now holds the path and no text.
  const sent = cardOf(b, legacy.id)!.body
  b = settleFileSync(b, legacy.id, sent, '.codeboard/files/Old notes.md')
  const migrated = cardOf(b, legacy.id)!
  assert.equal(migrated.body, '')
  assert.equal(migrated.format, undefined)
  assert.equal((migrated.props as { file: string }).file, '.codeboard/files/Old notes.md')

  // An agent's card_update on a file-backed doc sets a body: that is the next write to its file.
  b = updateCardContent(b, opened.id, { content: 'New **text**' }).board
  const pending = pendingFileSyncs(b, { docsToFiles: true }).find((s) => s.cardId === opened.id)
  assert.equal(pending?.type, 'write-doc')
  assert.equal(pending?.type === 'write-doc' && pending.file, '.codeboard/files/Plan.md')
  // A newer body arriving while the write was in flight is kept for the next write.
  const inFlight = pending!.type === 'write-doc' ? pending!.html : ''
  b = updateCardContent(b, opened.id, { content: 'Newer text' }).board
  b = settleFileSync(b, opened.id, inFlight)
  assert.match(cardOf(b, opened.id)!.body, /Newer text/)
  b = settleFileSync(b, opened.id, cardOf(b, opened.id)!.body)
  assert.equal(cardOf(b, opened.id)!.body, '')
  assert.equal(pendingFileSyncs(b, { docsToFiles: true }).filter((s) => s.cardId === opened.id).length, 0)

  // Reloading the board keeps a file-backed doc bodiless (normalize doesn't turn it back into an HTML doc).
  const again = normalizeBoard(JSON.parse(JSON.stringify(b)), 'p')
  assert.equal(cardOf(again, opened.id)!.body, '')
  assert.equal((cardOf(again, opened.id)!.props as { file: string }).file, '.codeboard/files/Plan.md')
})

test('an agent-created doc can start as a file: the card stores the path, not the text', () => {
  let b = emptyBoard('p')
  const t = addThread(b, { x: 0, y: 0 })
  b = t.board
  const r = createThreadSubcard(b, t.id, { kind: 'doc', title: 'Plan', content: '# Plan', file: '.codeboard/files/Plan.md' })
  const doc = cardOf(r.board, r.id)!
  assert.equal(doc.parentId, t.id)
  assert.equal(doc.body, '')
  assert.equal((doc.props as { file: string }).file, '.codeboard/files/Plan.md')
})

test('watcher rule: same bytes are ignored, a clean card reloads, a card with unsaved edits asks', () => {
  assert.equal(decideExternalChange({ diskHash: 'a', baseHash: 'a', dirty: false }), 'ignore')
  assert.equal(decideExternalChange({ diskHash: 'a', baseHash: 'a', dirty: true }), 'ignore', 'our own save')
  assert.equal(decideExternalChange({ diskHash: 'b', baseHash: 'a', dirty: false }), 'reload')
  assert.equal(decideExternalChange({ diskHash: 'b', baseHash: 'a', dirty: true }), 'conflict')
  assert.equal(decideExternalChange({ diskHash: 'b', baseHash: undefined, dirty: false }), 'reload')
})

function boardWithSheet(): { b: Board; sheet: string; t1: string; t2: string } {
  let b = emptyBoard('p')
  const s = addCard(b, { kind: 'sheet', title: 'Budget', props: { file: '/data/Budget.xlsx' }, x: 0, y: 0 })
  b = s.board
  const t1 = addThread(b, { x: 0, y: 0 })
  b = t1.board
  const t2 = addThread(b, { x: 0, y: 0 })
  b = t2.board
  return { b, sheet: s.id, t1: t1.id, t2: t2.id }
}

test('Office editor shows the earliest active thread referencing the file', () => {
  const { b: start, sheet, t1, t2 } = boardWithSheet()
  const ref = { kind: 'card' as const, id: sheet, title: 'Budget', cardKind: 'sheet' }
  assert.equal(fileLockOf(start, sheet), undefined)
  let b = sendMessage(start, t1, 'Add a totals row', undefined, [ref], 1000).board
  assert.equal(fileLockOf(b, sheet)?.threadId, t1)
  b = sendMessage(b, t2, 'Sort by amount', undefined, [ref], 2000).board
  assert.equal(fileLockOf(b, sheet)?.threadId, t1, 'the first thread remains visible while both run')
  assert.equal(fileLockOf(b, sheet, t1)?.threadId, t2)
})

test('agents get a pointer to a file card’s absolute path and edit it with their own tools', () => {
  const msg = formatUserTurnMessage({
    message: 'Tighten the intro',
    refs: [{ kind: 'card', id: 'a1', title: 'Essay', cardKind: 'doc', absPath: '/Users/me/repo/.codeboard/files/Essay.md', file: true }],
  })
  assert.match(msg, /path: \/Users\/me\/repo\/\.codeboard\/files\/Essay\.md/)
  assert.match(msg, /file_read\(\{"path":"\/Users\/me\/repo\/\.codeboard\/files\/Essay\.md"\}\)/)
  assert.match(msg, /edit the file at that path/)
  assert.doesNotMatch(msg, /card_read/)
})

test('project threads, forks, and delegates run concurrently even on the same Office file', async (t) => {
  const { b: start, sheet, t1, t2 } = boardWithSheet()
  let board = start
  const started: string[] = []
  const cancelled: string[] = []
  const steered: string[] = []
  let emit: (ev: AgentEvent) => void
  const agent: AgentApi = {
    async start(a) {
      started.push(a.cardThreadId!)
      return { threadId: `agent-${a.cardThreadId}`, runId: 'r1' }
    },
    async send(a) {
      started.push(a.cardThreadId!)
      return { threadId: a.thread, runId: 'r2' }
    },
    async show(a) {
      return { thread: { threadId: a.thread, status: 'running' }, messages: [] }
    },
    async steer(a) { steered.push(a.thread + ':' + a.message) },
    async cancel(id, run) { cancelled.push(id + ':' + run) },
    onEvent(cb) {
      emit = cb
      return () => {}
    },
  }
  const connection: Connection = { id: 'c', provider: 'claude', name: 'Claude', model: 'x' }
  const runner = new Runner({
    agent: () => agent, connection: () => connection, board: () => board, codebasePath: () => '/data',
    commit: (_, fn) => { board = fn(board) },
  })
  t.after(() => runner.dispose())
  const ref = { kind: 'card' as const, id: sheet, title: 'Budget', cardKind: 'sheet' }
  const props = (id: string) => threadPropsOf(cardOf(board, id))
  const last = (id: string) => props(id).messages.at(-1)!
  runner.send('p', t1, 'Add a totals row', undefined, [ref])
  runner.send('p', t2, 'Sort by amount', undefined, [ref])
  const fork = forkThread(board, t1, last(t1).id, 'Totals')
  board = fork.board
  runner.send('p', fork.id!, 'Check totals', undefined, [ref])
  const task = delegateTask(board, t1, { task: 'Review', title: 'Review', mode: 'async' })
  board = task.board
  runner.startReply('p', task.id, task.replyId)
  runner.send('p', t2, 'Second step')
  await tick()
  assert.deepEqual(new Set(started), new Set([t1, t2, fork.id, task.id]))
  assert.equal(started.length, 4)
  await runner.steer('p', t2, last(t2).id, 'Check the formulas', [ref])
  assert.equal(steered.length, 1)
  assert.ok(steered[0].startsWith('agent-' + t2 + ':Check the formulas'))
  assert.match(steered[0], /preserve concurrent edits/)
  runner.cancel('p', t1, last(t1).id)
  assert.deepEqual(cancelled, [`agent-${t1}:r1`])
  assert.equal(last(t1).status, 'cancelled')
  assert.equal(fileLockOf(board, sheet)?.threadId, t2)
  for (const id of [t2, fork.id!, task.id]) assert.equal(last(id).status, 'running')
  emit!({ type: 'completed', threadId: `agent-${t2}`, runId: 'r1', text: 'Sorted.' })
  await tick()
  assert.equal(started.length, 5)
  assert.equal(started.at(-1), t2)
  assert.equal(last(t2).status, 'running')
  assert.equal(last(fork.id!).status, 'running')
  assert.equal(last(task.id).status, 'running')
})
