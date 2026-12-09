import assert from 'node:assert/strict'
import test from 'node:test'
import {
  addCard,
  addDrawing,
  addThread,
  archiveCards,
  attachCard,
  convertForkToDoc,
  createCardFromChatDrop,
  createThreadSubcard,
  finishReplyDetailed,
  forkThread,
  makeMainCard,
  moveCard,
  moveDrawings,
  promoteCard,
  recordReplyFileChange,
  removeCard,
  removeDrawings,
  renameCard,
  resizeCard,
  resolveReplyRequest,
  restoreCard,
  retryReply,
  selectCardChild,
  sendMessage,
  settled,
  toggleCardSidebar,
  undoDrawing,
  updateCardContent,
  updateDrawing,
  updateReplyUsage,
  upsertReplyItem,
} from './board.ts'
import { browserPropsOf, browserTitleFromUrl, isLocalhostUrl, normalizeBrowserUrl, registerCardCore } from './cards.ts'
import type { Board } from './model.ts'
import {
  archivedCards,
  cardKind,
  cardNodeWidth,
  cardOf,
  childrenOf,
  descendantsOf,
  deviceRefOf,
  emptyBoard,
  forksOfThread,
  NODE_BROWSER_MOBILE_W,
  NODE_BROWSER_W,
  NODE_DEVTOOLS_W,
  NODE_FORK_W,
  NODE_TERMINAL_W,
  NODE_THREAD_W,
  normalizeBoard,
  rootCards,
  rootOfCard,
  terminalPropsOf,
  threadPropsOf,
} from './model.ts'
import { htmlToPlainText, markdownBlocks, markdownToHtml, parseVideoUrl, toDocHtml } from './html.ts'
import { parseReply, titleFrom } from './parse.ts'
import { formatUserTurnMessage } from './prompts.ts'

function chat(b: Board, threadId: string, ask: string, reply: string): Board {
  const r = sendMessage(b, threadId, ask)
  return finishReplyDetailed(r.board, threadId, r.replyId, reply).board
}

test('thread is a card type: messages append and title comes from the first message', () => {
  let { board: b, id } = addThread(emptyBoard('p'), { x: 10, y: 20 })
  b = chat(b, id, 'The poop toss is hard to aim, how do I fix it?', 'Show a landing ring.')
  b = chat(b, id, 'How big?', 'About the bowl.')
  const c = cardOf(b, id)!
  assert.equal(c.kind, 'thread')
  assert.equal(c.title, 'The poop toss is hard to aim, how do I fix it?')
  assert.deepEqual(
    threadPropsOf(c).messages.map((m) => [m.role, m.text]),
    [
      ['user', 'The poop toss is hard to aim, how do I fix it?'],
      ['agent', 'Show a landing ring.'],
      ['user', 'How big?'],
      ['agent', 'About the bowl.'],
    ],
  )
  assert.deepEqual([c.x, c.y], [10, 20])
  assert.equal(cardNodeWidth(c), NODE_THREAD_W)
})

test('pending replies stay running until settled', () => {
  const { board, id } = addThread(emptyBoard('p'), { x: 0, y: 0 })
  const r = sendMessage(board, id, 'Hi')
  const msgs = threadPropsOf(cardOf(r.board, id)!).messages
  assert.equal(msgs[1].status, 'running')
  assert.equal(settled(msgs).length, 0)
})

test('forks attach as subcards of the parent thread and become normal standalone cards when dragged out', () => {
  let { board: b, id } = addThread(emptyBoard('p'), { x: 0, y: 0 })
  b = chat(b, id, 'Q1', 'A1 with a landing ring')
  b = chat(b, id, 'Q2', 'A2')
  const a1 = threadPropsOf(cardOf(b, id)!).messages[1].id
  const f = forkThread(b, id, a1, 'a landing ring')
  b = f.board
  const parent = cardOf(b, id)!
  const fork = cardOf(b, f.id!)!
  assert.equal(fork.parentId, id)
  assert.equal(parent.sidebarOpen, true, 'creating a fork opens the parent overlay')
  assert.equal(parent.activeChildId, f.id)
  assert.equal(threadPropsOf(fork).forkOf!.quote, 'a landing ring')
  assert.match(threadPropsOf(fork).context!, /User: Q1\n\nAssistant: A1 with a landing ring/)
  assert.doesNotMatch(threadPropsOf(fork).context!, /Q2/)
  assert.equal(rootCards(b).length, 1)
  assert.deepEqual(childrenOf(b, id).map((c) => c.id), [f.id])
  assert.deepEqual(forksOfThread(b, id).map((c) => c.id), [f.id])

  // Promoting the fork moves it onto the board as a top-level card.
  b = promoteCard(b, f.id!, { x: 420, y: 180 })
  const promoted = cardOf(b, f.id!)!
  assert.equal(promoted.parentId, undefined)
  assert.deepEqual([promoted.x, promoted.y], [420, 180])
  assert.equal(promoted.cardW, NODE_FORK_W)
  assert.equal(rootCards(b).length, 2)
  assert.equal(cardOf(b, id)!.activeChildId, undefined)
})

test('dragging a reply block out of chat creates a standalone doc or html/chart card, not a fork', () => {
  let { board: b } = addThread(emptyBoard('p'), { x: 0, y: 0 })
  const textDrop = createCardFromChatDrop(b, '## Option A\n\nUse a **ring**.', { x: 920, y: 240 })
  b = textDrop.board
  const docCard = cardOf(b, textDrop.id)!
  assert.equal(docCard.kind, 'doc')
  assert.equal(docCard.parentId, undefined)
  assert.deepEqual([docCard.x, docCard.y], [920, 240])

  const htmlDrop = createCardFromChatDrop(b, '```html\n<div id="chart">Chart</div>\n```', { x: 1200, y: 240 })
  const htmlCard = cardOf(htmlDrop.board, htmlDrop.id)!
  assert.equal(htmlCard.kind, 'html')
  assert.match(htmlCard.body, /id="chart"/)
})

test('agent-created elements become attached subcards of the calling thread and can be promoted out', () => {
  let { board: b, id } = addThread(emptyBoard('p'), { x: 100, y: 50 })
  b = chat(b, id, 'Write a plan', 'Here it is.\n\n<<<ARTIFACT: Poop plan>>>\n# Poop plan\n\n## Goals\n\nAim better.\n<<<END_ARTIFACT>>>')
  const doc = b.cards.find((c) => c.kind === 'doc')!
  assert.equal(doc.title, 'Poop plan')
  assert.equal(doc.format, 'html')
  assert.equal(doc.body, '<h2>Goals</h2>\n<p>Aim better.</p>')
  assert.equal(doc.parentId, id)

  const t = cardOf(b, id)!
  assert.equal(t.activeChildId, doc.id)
  assert.equal(threadPropsOf(t).messages[1].wroteArtifact, true)

  // Updating in place via MCP helper or reply updates the subcard without creating duplicates.
  b = updateCardContent(b, doc.id, { content: '# Poop plan\n\n## Sound\n\nPlop.' }).board
  assert.equal(b.cards.filter((c) => c.kind === 'doc').length, 1)
  assert.match(cardOf(b, doc.id)!.body, /<h2>Sound<\/h2>/)

  // MCP createThreadSubcard also attaches cleanly to the calling thread.
  const sub = createThreadSubcard(b, id, { kind: 'html', title: 'Mini Dashboard', content: '<div>ok</div>' })
  assert.equal(cardOf(sub.board, sub.id)!.parentId, id)
  assert.equal(cardOf(sub.board, sub.id)!.kind, 'html')
})

test('any card can host subcards and lockedToParent cards (DevTools) cannot be promoted and delete with parent', () => {
  let b = emptyBoard('p')
  const br = addCard(b, { kind: 'browser', title: 'App', props: { url: 'localhost:5173' }, x: 100, y: 100 })
  b = br.board
  const dt = addCard(b, { kind: 'devtools', title: 'DevTools', parentId: br.id, lockedToParent: true, x: 0, y: 0 })
  b = dt.board
  const term = addCard(b, { kind: 'terminal', title: 'Dev server', parentId: br.id, props: { cwd: '/repo', command: 'npm run dev' }, x: 0, y: 0 })
  b = term.board

  assert.equal(cardNodeWidth(cardOf(b, dt.id)!), NODE_DEVTOOLS_W)
  assert.equal(cardOf(b, br.id)!.sidebarOpen, true)
  assert.equal(cardOf(b, br.id)!.activeChildId, term.id)
  assert.deepEqual(childrenOf(b, br.id).map((c) => c.id), [dt.id, term.id])
  assert.equal(rootOfCard(b, cardOf(b, term.id)!).id, br.id)

  // Locked DevTools cannot be promoted out of its Browser parent.
  const beforePromote = b
  b = promoteCard(b, dt.id, { x: 600, y: 100 })
  assert.equal(b, beforePromote)
  assert.equal(cardOf(b, dt.id)!.parentId, br.id)

  // Explicit sidebar toggle persists open/closed state.
  b = toggleCardSidebar(b, br.id, false)
  assert.equal(cardOf(b, br.id)!.sidebarOpen, false)
  b = toggleCardSidebar(b, br.id)
  assert.equal(cardOf(b, br.id)!.sidebarOpen, true)

  // Switching/clearing active child pane keeps state clean.
  b = selectCardChild(b, br.id, undefined)
  assert.equal(cardOf(b, br.id)!.activeChildId, undefined)
  b = selectCardChild(b, br.id, term.id)
  assert.equal(cardOf(b, br.id)!.activeChildId, term.id)

  // Attaching another standalone card works and guards against cycles.
  const th = addThread(b, { x: 900, y: 100 })
  b = attachCard(th.board, th.id, br.id)
  assert.equal(cardOf(b, th.id)!.parentId, br.id)
  const beforeCycle = b
  b = attachCard(b, br.id, term.id)
  assert.equal(b, beforeCycle)

  // Deleting the parent promotes non-locked children and deletes locked DevTools.
  b = removeCard(b, br.id)
  assert.equal(cardOf(b, br.id), undefined)
  assert.equal(cardOf(b, dt.id), undefined, 'locked DevTools deletes with parent')
  assert.equal(cardOf(b, term.id)!.parentId, undefined)
  assert.equal(cardOf(b, th.id)!.parentId, undefined)
})

test('moving and resizing cards', () => {
  let { board: b, id } = addThread(emptyBoard('p'), { x: 0, y: 0 })
  b = moveCard(b, id, 40.4, 60.6)
  assert.deepEqual([cardOf(b, id)!.x, cardOf(b, id)!.y], [40, 61])
  b = resizeCard(b, id, { x: 10, y: 20, w: 520, h: 480 })
  assert.deepEqual([cardOf(b, id)!.x, cardOf(b, id)!.y, cardOf(b, id)!.cardW, cardOf(b, id)!.cardH], [10, 20, 520, 480])
})

test('migrating v4 boards into unified v5 cards preserves docs, HTML elements, threads, forks, and interrupted runs', () => {
  const raw = {
    version: 4,
    projectId: 'p',
    updatedAt: 1,
    drawings: [],
    artifacts: [
      { id: 'a1', title: 'Plan', body: '# Plan\n\n## Goals\n\n- **Aim** better', x: 10, y: 20, createdAt: 1, updatedAt: 1 },
      { id: 'el1', kind: 'html', title: 'Widget', body: '<div>hi</div>', x: 300, y: 20, createdAt: 2, updatedAt: 2 },
    ],
    threads: [
      { id: 't1', title: 'Main', x: 0, y: 0, createdAt: 3, messages: [{ id: 'm1', role: 'agent', text: '', at: 3, status: 'running' }] },
      { id: 't2', title: 'Fork', x: 0, y: 0, createdAt: 4, messages: [], forkOf: { threadId: 't1', messageId: 'm1', quote: 'hi' } },
      { id: 't3', title: 'On Plan', x: 0, y: 0, createdAt: 5, messages: [], artifactId: 'a1' },
      { id: 't4', title: 'Hidden', x: 0, y: 0, createdAt: 6, messages: [], hidden: true },
    ],
  }
  const b = normalizeBoard(raw, 'p')
  assert.equal(b.version, 5)
  assert.equal(cardOf(b, 'a1')!.format, 'html')
  assert.equal(cardOf(b, 'a1')!.body, '<h2>Goals</h2>\n<ul><li><p><strong>Aim</strong> better</p></li></ul>')
  assert.equal(b.cards.filter((c) => c.kind === 'html' && !c.archived).length, 1)
  assert.equal(threadPropsOf(cardOf(b, 't1')!).messages[0].status, 'failed')
  assert.equal(cardOf(b, 't2')!.parentId, 't1')
  assert.equal(cardOf(b, 't3')!.parentId, 'a1')
  assert.equal(cardOf(b, 't4')!.archived, true)
  assert.equal(normalizeBoard({ version: 3 }, 'p').cards.length, 0)
})

test('archiving a card promotes non-locked children and restores cleanly', () => {
  let { board: b, id } = addThread(emptyBoard('p'), { x: 100, y: 50 }, 1)
  b = chat(b, id, 'Q', 'A')
  const a1 = threadPropsOf(cardOf(b, id)!).messages[1].id
  const f = forkThread(b, id, a1, 'A', 2)
  b = f.board

  b = archiveCards(b, [id], 3)
  assert.equal(cardOf(b, id)!.archived, true)
  assert.equal(archivedCards(b).length, 1)
  assert.equal(cardOf(b, f.id!)!.parentId, undefined, 'child fork is promoted onto the board')

  b = restoreCard(b, id, 4)
  assert.equal(cardOf(b, id)!.archived, undefined)
  assert.equal(archivedCards(b).length, 0)
})

test('convertForkToDoc turns a fork into an editable doc card with the fork thread attached', () => {
  let { board: b, id } = addThread(emptyBoard('p'), { x: 100, y: 100 })
  b = chat(b, id, 'Q', 'Key insight')
  const a1 = threadPropsOf(cardOf(b, id)!).messages[1].id
  const f = forkThread(b, id, a1, 'Key insight')
  b = f.board
  const res = convertForkToDoc(b, f.id!)
  assert.ok(res.docId)
  const doc = cardOf(res.board, res.docId!)!
  assert.equal(doc.kind, 'doc')
  assert.match(doc.body, /Key insight/)
  assert.equal(cardOf(res.board, f.id!)!.parentId, doc.id)
})

test('HTML element replies create repo-backed HTML subcards and write HTML payload', () => {
  let { board: b, id } = addThread(emptyBoard('p'), { x: 50, y: 60 })
  const r = sendMessage(b, id, 'Build a counter')
  const res = finishReplyDetailed(r.board, id, r.replyId, 'Built it.\n\n<<<HTML_ELEMENT: Counter>>>\n<button>0</button>\n<<<END_HTML_ELEMENT>>>')
  assert.ok(res.writtenHtml)
  assert.equal(res.writtenHtml!.html, '<button>0</button>')
  const el = cardOf(res.board, res.writtenHtml!.id)!
  assert.equal(el.kind, 'html')
  assert.equal(el.parentId, id)
  assert.equal(el.htmlFile, `.codeboard/elements/${el.id}/index.html`)
})

test('zero-prompt message formatting sends user text verbatim and appends lightweight MCP pointers for composer refs', () => {
  assert.equal(formatUserTurnMessage({ message: 'Hello world' }), 'Hello world')
  const withRef = formatUserTurnMessage({
    message: 'Check logs',
    refs: [{ kind: 'card', id: 'tm-1', title: 'Dev', cardKind: 'terminal' }],
  })
  assert.match(withRef, /^Check logs\n\n<codeboard_context version="1">/)
  assert.match(withRef, /card_read\(\{"id":"tm-1"\}\)/)
  assert.doesNotMatch(withRef, /<<<MESSAGE>>>/)
})

test('browser & terminal card specs, parseReply, drawings, and custom card registry plugin', () => {
  assert.equal(normalizeBrowserUrl('localhost:5173'), 'http://localhost:5173')
  assert.equal(normalizeBrowserUrl(':3000/app'), 'http://localhost:3000/app')
  assert.equal(normalizeBrowserUrl('example.com'), 'https://example.com')
  assert.equal(isLocalhostUrl('http://localhost:3000'), true)
  assert.equal(isLocalhostUrl('https://example.com'), false)
  assert.equal(browserTitleFromUrl('http://localhost:5173/dashboard'), 'localhost:5173/dashboard')

  let b = emptyBoard('p')
  const br = addCard(b, { kind: 'browser', title: 'Preview', props: { url: 'localhost:5173', viewportPreset: 'desktop' }, x: 0, y: 0 })
  b = br.board
  assert.equal(cardNodeWidth(cardOf(b, br.id)!), NODE_BROWSER_W)
  assert.equal(browserPropsOf(cardOf(b, br.id)!).url, 'http://localhost:5173')
  const mob = addCard(b, { kind: 'browser', title: 'Mobile', props: { url: 'localhost:5173', viewportPreset: 'mobile' }, x: 0, y: 0 })
  assert.equal(cardNodeWidth(cardOf(mob.board, mob.id)!), NODE_BROWSER_MOBILE_W)

  const term = addCard(b, { kind: 'terminal', title: 'Dev', props: { cwd: '/repo', command: 'npm run dev' }, x: 0, y: 0 })
  const tc = cardOf(term.board, term.id)!
  assert.equal(cardKind(tc), 'terminal')
  assert.equal(cardNodeWidth(tc), NODE_TERMINAL_W)
  assert.equal(terminalPropsOf(tc).cwd, '/repo')

  assert.deepEqual(parseReply('Just text'), { text: 'Just text' })
  const r = parseReply('Intro\n<<<ARTIFACT>>>\n```markdown\n# From heading\n\nBody\n```\n<<<END_ARTIFACT>>>\nOutro')
  assert.equal(r.artifact!.title, 'From heading')
  assert.equal(titleFrom('x'.repeat(80)).length, 58)
  assert.ok(Object.keys(markdownBlocks('# H\n\nPara\n\n- A\n- B').blocks).length >= 3)

  const d = addDrawing(b, { kind: 'rect', x: 10, y: 20, w: 100, h: 50, color: '#fff', strokeWidth: 4 })
  b = moveDrawings(d.board, [d.id], 5, -5)
  assert.deepEqual([b.drawings[0].x, b.drawings[0].y], [15, 15])
  b = updateDrawing(b, d.id, { color: '#f00' })
  assert.equal(b.drawings[0].color, '#f00')
  b = undoDrawing(b)
  assert.equal(b.drawings.length, 0)
  b = removeDrawings(b, ['missing'])
  assert.equal(b.drawings.length, 0)

  registerCardCore({
    kind: 'custom-note',
    label: 'Custom Note',
    idPrefix: 'cn',
    defaultWidth: 420,
    deleteLabel: 'Delete custom note…',
  })
  const added = addCard(emptyBoard('p'), { kind: 'custom-note', title: 'Hi', body: 'World', x: 0, y: 0 })
  assert.equal(cardNodeWidth(cardOf(added.board, added.id)!), 420)
})

test('structured trace items upsert, append deltas, resolve requests, track usage, and settle on finish', () => {
  let { board: b, id } = addThread(emptyBoard('p'), { x: 0, y: 0 }, 1000)
  const sent = sendMessage(b, id, 'Inspect code', undefined, undefined, 1000)
  b = sent.board
  const rid = sent.replyId
  assert.equal(threadPropsOf(cardOf(b, id)!).messages[1].startedAt, 1000)

  b = upsertReplyItem(b, id, rid, { id: 'r1', kind: 'reasoning', text: 'First ', streaming: true }, 'append_text')
  b = upsertReplyItem(b, id, rid, { id: 'r1', kind: 'reasoning', text: 'thought.', streaming: true }, 'append_text')
  b = upsertReplyItem(b, id, rid, { id: 't1', kind: 'tool', category: 'command', name: 'npm test', status: 'running', output: 'line1\n' })
  b = upsertReplyItem(b, id, rid, { id: 't1', kind: 'tool', category: 'command', name: 'npm test', status: 'running', output: 'line2' }, 'append_output')
  b = upsertReplyItem(b, id, rid, {
    id: 'req:1',
    kind: 'request',
    requestId: 'req-1',
    requestKind: 'approval',
    title: 'Run test',
    status: 'pending',
  })
  b = resolveReplyRequest(b, id, rid, 'req-1', 'Approved', 'resolved')
  b = updateReplyUsage(b, id, rid, { inputTokens: 500, outputTokens: 120 }, 'opus')
  b = finishReplyDetailed(b, id, rid, 'Done.', 5000, { model: 'opus', usage: { inputTokens: 500, outputTokens: 120 } }).board

  const msg = threadPropsOf(cardOf(b, id)!).messages[1]
  assert.equal(msg.finishedAt, 5000)
  assert.equal(msg.model, 'opus')
  assert.equal(msg.usage?.outputTokens, 120)
  assert.equal((msg.items![0] as { text: string }).text, 'First thought.')
  assert.equal((msg.items![0] as { streaming?: boolean }).streaming, false)
  assert.equal((msg.items![1] as { output?: string }).output, 'line1\nline2')
  assert.equal((msg.items![1] as { status: string }).status, 'failed', 'unfinished tool settles as failed')
  assert.equal((msg.items![2] as { status: string }).status, 'resolved')
})

test('device cards: phone-height card, device ref from props, and a pointer that names the watched device', () => {
  let b: Board = emptyBoard('p1')
  const r = addCard(b, { kind: 'device', title: 'Device', x: 0, y: 0 })
  b = r.board
  const card = cardOf(b, r.id)!
  assert.equal(card.cardH, 780)
  assert.equal(deviceRefOf(card), undefined, 'no device chosen yet')
  const chosen = { ...card, props: { deviceId: '8451610C-0802-40CA-B468-006C96FD2EEB', platform: 'ios', deviceName: 'iPhone 17' } }
  const ref = deviceRefOf(chosen)
  assert.deepEqual(ref, { id: '8451610C-0802-40CA-B468-006C96FD2EEB', platform: 'ios', name: 'iPhone 17' })
  const msg = formatUserTurnMessage({ message: 'Open Settings', refs: [{ kind: 'card', id: r.id, title: 'iPhone 17', cardKind: 'device', device: ref }] })
  assert.match(msg, /<context kind="device" id="dv-/)
  assert.match(msg, /device: iPhone 17 \(iOS simulator, id 8451610C-0802-40CA-B468-006C96FD2EEB\)/)
  assert.match(msg, /agent_device MCP tools are bound to it/)
})

test('subcards nest to any depth: attach to the drop target, pull out with the subtree, cycle-safe', () => {
  let b: Board = emptyBoard('p')
  const a = addCard(b, { kind: 'doc', title: 'A', x: 0, y: 0 }); b = a.board
  const bb = addCard(b, { kind: 'doc', title: 'B', x: 800, y: 0 }); b = bb.board
  const c = addCard(b, { kind: 'doc', title: 'C', x: 1600, y: 0 }); b = c.board
  const d = addCard(b, { kind: 'doc', title: 'D', x: 2400, y: 0 }); b = d.board

  // A ⟵ B ⟵ C: attaching to a subcard nests under it instead of flattening to the root.
  b = attachCard(b, bb.id, a.id)
  b = attachCard(b, c.id, bb.id)
  assert.equal(cardOf(b, c.id)!.parentId, bb.id)
  assert.equal(cardOf(b, bb.id)!.activeChildId, c.id, 'opening chains: B shows C')
  assert.equal(rootOfCard(b, cardOf(b, c.id)!).id, a.id)

  // An older card (D) attached under a newer one still counts as a descendant (order-independent).
  b = attachCard(b, d.id, c.id)
  assert.deepEqual(descendantsOf(b, a.id).map((x) => x.id).sort(), [bb.id, c.id, d.id].sort())

  // Cycles are refused: A can't go inside its own subtree.
  const before = b
  assert.equal(attachCard(b, a.id, d.id), before)
  assert.equal(attachCard(b, bb.id, c.id), before)

  // Pulling B out brings C and D along.
  b = promoteCard(b, bb.id, { x: 100, y: 900 })
  assert.equal(cardOf(b, bb.id)!.parentId, undefined)
  assert.equal(cardOf(b, c.id)!.parentId, bb.id)
  assert.equal(cardOf(b, d.id)!.parentId, c.id)
  assert.equal(cardOf(b, a.id)!.activeChildId, undefined, 'A no longer shows B')

  // Attaching a card that has its own subcards moves the whole subtree under the target.
  b = attachCard(b, bb.id, a.id)
  assert.equal(cardOf(b, bb.id)!.parentId, a.id)
  assert.equal(cardOf(b, d.id)!.parentId, c.id)
})

test('delete and archive move subcards up one level; locked subcards go with their parent', () => {
  let b: Board = emptyBoard('p')
  const a = addCard(b, { kind: 'browser', title: 'A', props: { url: 'localhost:3000' }, x: 10, y: 20 }); b = a.board
  const mid = addCard(b, { kind: 'doc', title: 'Mid', parentId: a.id, x: 0, y: 0 }); b = mid.board
  const k1 = addCard(b, { kind: 'doc', title: 'K1', parentId: mid.id, x: 0, y: 0 }); b = k1.board
  const k2 = addCard(b, { kind: 'terminal', title: 'K2', parentId: mid.id, x: 0, y: 0 }); b = k2.board
  const gk = addCard(b, { kind: 'doc', title: 'GK', parentId: k1.id, x: 0, y: 0 }); b = gk.board
  const dt = addCard(b, { kind: 'devtools', title: 'DevTools', parentId: mid.id, lockedToParent: true, x: 0, y: 0 }); b = dt.board

  // Deleting a subcard: its children attach to its parent, grandchildren stay put, locked DevTools is removed.
  let del = removeCard(b, mid.id)
  assert.equal(cardOf(del, mid.id), undefined)
  assert.equal(cardOf(del, dt.id), undefined)
  assert.equal(cardOf(del, k1.id)!.parentId, a.id)
  assert.equal(cardOf(del, k2.id)!.parentId, a.id)
  assert.equal(cardOf(del, gk.id)!.parentId, k1.id)
  assert.equal(cardOf(del, a.id)!.activeChildId, k1.id, "parent's panel moves to a moved-up child")

  // Deleting a top-level card puts its children on the board at its spot.
  del = removeCard(del, a.id)
  assert.equal(cardOf(del, k1.id)!.parentId, undefined)
  assert.equal(cardOf(del, k1.id)!.x, 10)
  assert.equal(cardOf(del, gk.id)!.parentId, k1.id, 'subtree stays attached')

  // Archive behaves the same: children move up to the nearest ancestor that stays.
  let arch = archiveCards(b, [mid.id])
  assert.equal(cardOf(arch, mid.id)!.archived, true)
  assert.equal(cardOf(arch, dt.id)!.archived, true, 'locked subcard archived with it')
  assert.equal(cardOf(arch, k1.id)!.parentId, a.id)
  assert.equal(cardOf(arch, gk.id)!.parentId, k1.id)
  // Archiving a parent and its child together moves grandchildren past both.
  arch = archiveCards(b, [a.id, mid.id])
  assert.equal(cardOf(arch, k1.id)!.parentId, undefined)
  assert.equal(cardOf(arch, gk.id)!.parentId, k1.id)
})

test('make main swaps a subcard with its parent; forks and agent cards attach to the thread itself', () => {
  let b: Board = emptyBoard('p')
  const root = addCard(b, { kind: 'doc', title: 'Root', x: 0, y: 0 }); b = root.board
  let t = addThread(b, { parentId: root.id }); b = t.board
  b = resizeCard(b, t.id, { w: 500, h: 600 })
  b = chat(b, t.id, 'Q', 'A')
  const answer = threadPropsOf(cardOf(b, t.id)!).messages[1].id

  // A fork of a nested thread attaches to that thread, not the board root.
  const f = forkThread(b, t.id, answer, 'A'); b = f.board
  assert.equal(cardOf(b, f.id!)!.parentId, t.id)

  // card_create attaches to the calling (nested) thread.
  const sub = createThreadSubcard(b, t.id, { kind: 'html', title: 'Widget', content: '<p>w</p>' }); b = sub.board
  assert.equal(cardOf(b, sub.id)!.parentId, t.id)

  // Make main: the widget takes the thread's place (parent, size); the thread becomes its subcard, panel open,
  // and keeps its other subcard (the fork).
  b = resizeCard(b, sub.id, { w: 300, h: 200 })
  b = makeMainCard(b, sub.id)
  const w = cardOf(b, sub.id)!
  const th = cardOf(b, t.id)!
  assert.equal(w.parentId, root.id)
  assert.equal(w.cardW, 500)
  assert.equal(w.cardH, 600)
  assert.equal(w.activeChildId, t.id)
  assert.equal(w.sidebarOpen, true)
  assert.equal(th.parentId, sub.id)
  assert.equal(th.cardW, 300)
  assert.equal(cardOf(b, f.id!)!.parentId, t.id)
  assert.equal(cardOf(b, root.id)!.activeChildId, sub.id, 'grandparent now shows the new main card')
  assert.equal(threadPropsOf(th).messages.length, 2, 'thread keeps its chat')

  // placement "main" from card_create: a top-level thread hands its spot to the new card.
  let b2: Board = emptyBoard('p')
  const top = addThread(b2, { x: 300, y: 400 }); b2 = top.board
  const app = createThreadSubcard(b2, top.id, { kind: 'html', title: 'Dashboard', content: '<p>d</p>', placement: 'main' }); b2 = app.board
  assert.equal(cardOf(b2, app.id)!.parentId, undefined)
  assert.equal(cardOf(b2, app.id)!.x, 300)
  assert.equal(cardOf(b2, app.id)!.y, 400)
  assert.equal(cardOf(b2, top.id)!.parentId, app.id)
  assert.equal(cardOf(b2, app.id)!.activeChildId, top.id)

  // Locked or top-level cards can't be made main.
  assert.equal(makeMainCard(b2, app.id), b2)
})

test('a section dragged out of a reply is named after its heading', () => {
  const b: Board = emptyBoard('p')
  const r = createCardFromChatDrop(b, '## Recommendation\n\nLead the landing page with a 30-second demo.', { x: 0, y: 0 })
  assert.equal(cardOf(r.board, r.id)!.title, 'Recommendation')
  const plain = createCardFromChatDrop(b, 'Lead the landing page with a 30-second demo of an agent shipping a change.', { x: 0, y: 0 })
  assert.equal(cardOf(plain.board, plain.id)!.title, 'Lead the landing page with a 30-second demo o…')
})

test('edge cases: archived parent links, locked subcard descendants, HTML drops with images, HTML entities, and parseReply', () => {
  // Archiving a card with a locked subcard that itself has a child moves the child up; reloading keeps archived parent links.
  let b: Board = emptyBoard('p')
  const br = addCard(b, { kind: 'browser', title: 'App', props: { url: 'localhost:3000' }, x: 100, y: 100 }); b = br.board
  const dt = addCard(b, { kind: 'devtools', title: 'DevTools', parentId: br.id, lockedToParent: true, x: 0, y: 0 }); b = dt.board
  const note = addCard(b, { kind: 'doc', title: 'Note', parentId: dt.id, x: 0, y: 0 }); b = note.board
  const sib = addCard(b, { kind: 'doc', title: 'Sib', parentId: br.id, x: 0, y: 0 }); b = sib.board
  // Make main refuses to swap a child with a locked parent.
  assert.equal(makeMainCard(b, note.id), b)

  const arch = archiveCards(b, [br.id], 50)
  assert.equal(cardOf(arch, dt.id)!.archived, true)
  assert.equal(cardOf(arch, note.id)!.parentId, undefined, 'child under locked subcard moves out cleanly')
  assert.equal(cardOf(arch, sib.id)!.parentId, undefined)
  assert.notEqual(cardOf(arch, note.id)!.y, cardOf(arch, sib.id)!.y, 'multiple promoted children stagger vertically')
  const reloaded = normalizeBoard(JSON.parse(JSON.stringify(arch)), 'p')
  assert.equal(cardOf(reloaded, dt.id)!.parentId, br.id, 'archived child keeps its archived parent link across reload')

  // Fenced HTML with an <img> stays an html card (not rewritten into a doc), and CRLF fences work.
  const imgs = new Map([['shot.png', { file: '.codeboard/assets/shot.png' }]])
  const htmlDrop = createCardFromChatDrop(emptyBoard('p'), '```html\r\n<img src="shot.png">\r\n```', { x: 0, y: 0 }, 1, imgs)
  assert.equal(htmlDrop.kind, 'html')
  assert.equal(htmlDrop.html, '<img src="shot.png">')

  // Retrying a reply clears stale changedFiles from the aborted attempt.
  let tb = emptyBoard('p')
  const th = addThread(tb, { x: 0, y: 0 }); tb = th.board
  const sent = sendMessage(tb, th.id, 'Edit'); tb = sent.board
  tb = recordReplyFileChange(tb, th.id, sent.replyId, 'src/a.ts')
  tb = retryReply(tb, th.id, sent.replyId, 99)
  assert.equal(threadPropsOf(cardOf(tb, th.id)!).messages[1].changedFiles, undefined)

  // Browser URL query/hash shorthands and terminal blank-prop cleanup.
  assert.equal(normalizeBrowserUrl('localhost:3000?a=1'), 'http://localhost:3000?a=1')
  assert.equal(normalizeBrowserUrl(':5173#top'), 'http://localhost:5173#top')
  const normTerm = normalizeBoard({
    version: 5,
    projectId: 'p',
    updatedAt: 1,
    cards: [{ id: 'term-1', kind: 'terminal', title: 'T', body: '', props: { cwd: '   ', command: '' }, x: 0, y: 0, createdAt: 1, updatedAt: 1 }],
    drawings: [],
  }, 'p')
  assert.deepEqual(cardOf(normTerm, 'term-1')!.props, {})

  // HTML entity decoding is single-pass and never throws on out-of-range code points.
  assert.equal(htmlToPlainText('<p>&#99999999; &#x110000; &#38;lt;</p>'), '&#99999999; &#x110000; &lt;')
  assert.equal(markdownToHtml('Code `&#99999999;`'), '<p>Code <code>&amp;#99999999;</code></p>')
  assert.equal(toDocHtml('# Q&A\n\nBody', 'Q&A'), '<p>Body</p>')
  assert.equal(toDocHtml('# **Plan**\n\nBody', 'Plan'), '<p>Body</p>')
  assert.deepEqual(parseVideoUrl('https://cdn.example.com/clip.mp4?token=1'), {
    kind: 'video',
    src: 'https://cdn.example.com/clip.mp4?token=1',
    title: 'clip.mp4',
  })

  // parseReply unwraps uppercase Markdown fences and falls back when a quoted title is empty.
  const parsed = parseReply('<<<ARTIFACT: "" >>>\n```Markdown\nBody\n```\n<<<END_ARTIFACT>>>')
  assert.equal(parsed.artifact?.title, 'Untitled')
  assert.equal(parsed.artifact?.body, 'Body')
})
