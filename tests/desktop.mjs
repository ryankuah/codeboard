// End-to-end Electron Playwright test for the unified CardStage architecture:
// - Zero board relationship lines/edges
// - Thread as a first-class card type alongside Doc, HTML, Browser, Terminal, Media
// - Standardized attached sidebar toggle on all card types (persists open on deselect)
// - Zero unmount/remount across sidebar collapse/expand, child promotion, and viewport Pickup/Place
// - Dragging a Doc card onto a Thread card creates a sidebar reference and snaps the Doc back
// - Browser card with an attached Terminal child running real shell commands
// - Persistence across app restart
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { _electron } from 'playwright-core'

const data = await mkdtemp(join(tmpdir(), 'codeboard-desktop-'))
const workspaceParent = await mkdtemp(join(tmpdir(), 'codeboard-repos-'))
const repoPath = join(workspaceParent, 'life-repo')
const shots = process.env.CODEBOARD_SHOTS
if (shots) await mkdir(shots, { recursive: true })

const trashDir = join(data, 'trash')
const env = { ...process.env, CODEBOARD_DATA_DIR: data, CODEBOARD_AGENT: 'fake', CODEBOARD_AGENT_RUN_MS: '180', CODEBOARD_TRASH_DIR: trashDir }
delete env.ELECTRON_RUN_AS_NODE

// A one-page PDF that says "Hello PDF" (xref offsets computed below).
const TINY_PDF = (() => {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  const stream = 'BT /F1 24 Tf 40 70 Td (Hello PDF) Tj ET'
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
  let out = '%PDF-1.4\n'
  const offsets = []
  objs.forEach((o, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return out
})()

const errors = []
let app
let page
let step = 0

async function launch() {
  app = await _electron.launch({ args: ['.'], env })
  page = await app.firstWindow()
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text() + (/Failed to load resource/.test(m.text()) && m.location()?.url ? ` (${m.location().url})` : '')))
  await page.locator('.side').waitFor()
}

async function shot(name) {
  step++
  if (!shots) return
  await page.waitForTimeout(160)
  await page.screenshot({ path: join(shots, `${String(step).padStart(2, '0')}-${name}.png`) })
}

const pane = () => page.locator('.react-flow__pane')
const cardById = (id) => page.locator(`.rf-card[data-frame-id="${id}"]`)
const idle = () => page.waitForFunction(() => !document.querySelector('.msg.running'), null, { timeout: 20_000 })
const readBoard = async () => JSON.parse(await readFile(join(repoPath, '.codeboard', 'board.json'), 'utf8'))
const cardOfBoard = (b, id) => b.cards.find((c) => c.id === id)
const settle = (ms = 350) => page.waitForTimeout(ms)

async function boardWhere(pred, what) {
  const until = Date.now() + 8000
  for (;;) {
    const b = await readBoard().catch(() => null)
    if (b && pred(b)) return b
    if (Date.now() > until) throw new Error(`board.json never showed: ${what}`)
    await page.waitForTimeout(100)
  }
}

async function send(scope, text) {
  const box = scope.getByLabel('Message', { exact: true })
  if (!(await box.count())) await scope.locator('.rf-card-title').first().click()
  await box.fill(text)
  await box.press('Enter')
}

// A pane-relative point whose topmost element is the bare board (no card, toolbar or panel over it).
async function emptyPanePoint(prefer = { x: 300, y: 300 }) {
  const box = await pane().boundingBox()
  return page.evaluate(({ box, prefer }) => {
    const free = (x, y) => document.elementFromPoint(box.x + x, box.y + y)?.classList.contains('react-flow__pane')
    // Need room around the point too, so the menu click isn't right at a card edge.
    const roomy = (x, y) => [[0, 0], [40, 0], [-40, 0], [0, 40], [0, -40]].every(([dx, dy]) => free(x + dx, y + dy))
    if (roomy(prefer.x, prefer.y)) return prefer
    for (let y = 120; y < box.height - 60; y += 40) for (let x = 60; x < box.width - 60; x += 40) if (roomy(x, y)) return { x, y }
    throw new Error('no empty board space to right-click')
  }, { box, prefer })
}

// Right-click empty board space → add-card menu → pick a card type.
async function addFromMenu(x, y, label) {
  const pt = await emptyPanePoint({ x, y })
  await pane().click({ button: 'right', position: pt })
  const menu = page.getByRole('menu', { name: 'Add card' })
  await menu.waitFor()
  await menu.getByRole('menuitem', { name: new RegExp(`^${label}`) }).click()
  await menu.waitFor({ state: 'hidden' })
}

async function rightClickNewThread(x, y, text) {
  const before = await page.locator('.rf-thread-card').count()
  await addFromMenu(x, y, 'Thread')
  await page.waitForFunction((n) => document.querySelectorAll('.rf-thread-card').length > n, before)
  const card = page.locator('.rf-thread-card[data-active="true"]')
  await card.waitFor()
  if (text) {
    const box = card.getByLabel('Message', { exact: true })
    await box.fill(text)
    await box.press('Enter')
  }
  return card
}

try {
  await launch()

  // 1. Create a repo-backed project folder.
  await page.getByText('Open or create a project folder').waitFor()
  await page.getByRole('button', { name: 'Add project' }).first().click()
  await page.getByRole('tab', { name: 'Create folder' }).click()
  await page.getByLabel('New folder name').fill('life-repo')
  await page.getByLabel('Parent folder').fill(workspaceParent)
  await page.getByRole('button', { name: 'Create project' }).click()
  await page.getByText(/Right-click to add a card/).waitFor()
  await boardWhere((b) => b.version === 5, 'initial v5 board.json saved')
  assert.equal(await page.locator('.react-flow__edge').count(), 0, 'no board relationship edges')

  // 2. Configure provider.
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('dialog', { name: 'Settings' }).waitFor()
  await page.getByRole('button', { name: 'Add provider' }).click()
  await page.locator('.connform').getByRole('button', { name: 'Add connection' }).click()
  await page.getByRole('dialog', { name: 'Settings' }).waitFor({ state: 'hidden' })

  // 2b. The top toolbar no longer adds cards; right-click on empty board opens the add menu instead.
  assert.equal(await page.getByRole('toolbar', { name: 'Board tools' }).getByRole('button', { name: /thread|browser|terminal/i }).count(), 0, 'no card buttons in the toolbar')
  await pane().click({ button: 'right', position: await emptyPanePoint({ x: 300, y: 300 }) })
  const addMenu = page.getByRole('menu', { name: 'Add card' })
  await addMenu.waitFor()
  await shot('add-menu')
  const labels = await addMenu.getByRole('menuitem').allInnerTexts()
  for (const want of ['Thread', 'Browser', 'Terminal', 'Doc', 'HTML']) {
    assert.ok(labels.some((l) => l.startsWith(want)), `add menu lists ${want}`)
  }
  assert.equal(await page.locator('.rf-thread-card').count(), 0, 'right-click alone creates nothing')
  await page.keyboard.press('Escape')
  await addMenu.waitFor({ state: 'hidden' })
  // Type-to-filter, arrows and Enter: "do" leaves only Doc → Enter creates it at the click point.
  await pane().click({ button: 'right', position: await emptyPanePoint({ x: 520, y: 260 }) })
  await addMenu.waitFor()
  await page.keyboard.type('doc')
  assert.equal(await addMenu.getByRole('menuitem').count(), 1, 'filter narrows the list')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await addMenu.waitFor({ state: 'hidden' })
  let menuDoc = await boardWhere((x) => x.cards.some((c) => c.kind === 'doc'), 'doc created from add menu')
  const menuDocId = menuDoc.cards.find((c) => c.kind === 'doc').id
  // A new doc is a Markdown file under .codeboard/files/; board.json keeps only its path.
  const menuDocCard = menuDoc.cards.find((c) => c.id === menuDocId)
  assert.equal(menuDocCard.props?.file, '.codeboard/files/Untitled doc.md')
  assert.equal(menuDocCard.body, '')
  assert.ok(existsSync(join(repoPath, '.codeboard', 'files', 'Untitled doc.md')), 'new doc file exists')
  // Right-clicking a card still opens that card's own menu, not the add menu.
  await cardById(menuDocId).locator('.rf-card-head').click({ button: 'right' })
  await settle(150)
  assert.equal(await addMenu.count(), 0, 'right-clicking a card does not open the add menu')
  await page.keyboard.press('Escape')
  await page.getByRole('menu').first().waitFor({ state: 'hidden' }).catch(() => {})
  await cardById(menuDocId).getByRole('button', { name: /^Delete / }).click()
  await page.getByRole('dialog').getByRole('button', { name: /Delete/ }).click().catch(() => {})
  await boardWhere((x) => !x.cards.some((c) => c.id === menuDocId), 'menu doc removed')
  // Its file was one Codeboard made, so it went to the Trash with the card.
  for (let i = 0; i < 40 && existsSync(join(repoPath, '.codeboard', 'files', 'Untitled doc.md')); i++) await settle(100)
  assert.equal(existsSync(join(repoPath, '.codeboard', 'files', 'Untitled doc.md')), false, 'deleted doc file moved out')
  assert.ok((await readdir(trashDir)).some((f) => f.endsWith('Untitled doc.md')), 'deleted doc file is in the Trash')

  // 3. Create a thread card, send a message, and fork via right-click into its attached sidebar pane.
  const mainThread = await rightClickNewThread(360, 220, 'How does the toss work?')
  const mainId = await mainThread.getAttribute('data-frame-id')
  await idle()
  await settle()

  const replyEl = cardById(mainId).locator('.msg.agent .msg-body').first()
  await replyEl.click({ button: 'right' })
  const forkInput = page.getByLabel('Fork message')
  await forkInput.waitFor()
  await forkInput.fill('Explain the arc')
  await forkInput.press('Enter')
  await idle()
  await settle()

  let b = await boardWhere((x) => x.cards.some((c) => c.parentId === mainId), 'fork attached to parent sidebar')
  const forkCardData = b.cards.find((c) => c.parentId === mainId)
  assert.ok(forkCardData, 'fork exists as child card')
  assert.equal(b.cards.find((c) => c.id === mainId).sidebarOpen, true, 'parent sidebar opened on fork')
  assert.equal(await page.locator('.react-flow__edge').count(), 0, 'still zero relationship lines on the board')

  // Clicking empty board deselects, but the attached sidebar MUST stay open!
  await pane().click({ position: { x: 40, y: 40 } })
  await settle(200)
  assert.equal(await cardById(mainId).locator('.card-subbar-overlay').isVisible(), true, 'subcard bar does not auto-close on deselect')

  // Stamp DOM identity on the fork card before toggling sidebar closed & back open, and before promoting.
  await page.evaluate((fid) => {
    const el = document.querySelector(`.rf-card[data-frame-id="${fid}"]`)
    window.__forkDomRef = el
  }, forkCardData.id)

  // Clicking the fork's chip in the subcard bar hides its attached panel → child stays mounted (hidden), zero unmount!
  const toggleBtn = cardById(mainId).locator('.card-subbar-overlay').getByRole('button', { name: forkCardData.title, exact: true })
  await toggleBtn.click()
  await settle(150)
  const hiddenPreserved = await page.evaluate((fid) => {
    const el = document.querySelector(`.rf-card[data-frame-id="${fid}"]`)
    return el === window.__forkDomRef && getComputedStyle(el).visibility === 'hidden'
  }, forkCardData.id)
  assert.equal(hiddenPreserved, true, 'collapsing sidebar hides child without unmounting')

  // Click the chip again → panel reopens with the exact same DOM node!
  await toggleBtn.click()
  await settle(150)
  const reopenPreserved = await page.evaluate((fid) => {
    const el = document.querySelector(`.rf-card[data-frame-id="${fid}"]`)
    return el === window.__forkDomRef && getComputedStyle(el).visibility === 'visible'
  }, forkCardData.id)
  assert.equal(reopenPreserved, true, 'reopening sidebar keeps exact same DOM node')

  // Promote fork to standalone card → exact same DOM node!
  await cardById(forkCardData.id).getByRole('button', { name: /^Promote .* to board$/ }).click()
  await settle(250)
  const promotePreserved = await page.evaluate((fid) => {
    return document.querySelector(`.rf-card[data-frame-id="${fid}"]`) === window.__forkDomRef
  }, forkCardData.id)
  assert.equal(promotePreserved, true, 'promoting fork onto board does not unmount/remount it')
  await shot('promoted-fork')

  // 4. A fresh thread writes a Doc card through the card_create MCP tool → it becomes an attached subcard of that thread.
  await addFromMenu(700, 520, 'Thread')
  await settle(200)
  const docThread = page.locator('.rf-thread-card[data-active="true"]')
  const docThreadId = await docThread.getAttribute('data-frame-id')
  await send(docThread, 'Write a plan document for the toss')
  await idle()
  b = await boardWhere((x) => x.cards.some((c) => c.kind === 'doc'), 'doc created from thread')
  const docData = b.cards.find((c) => c.kind === 'doc')
  assert.ok(docData, 'doc card created')
  assert.equal(docData.parentId, docThreadId, 'agent-created doc is attached to the thread that made it')
  assert.match(docData.props?.file ?? '', /^\.codeboard\/files\/.+\.md$/, 'agent-created doc is a Markdown file')
  assert.equal(docData.body, '')
  assert.match(await readFile(join(repoPath, docData.props.file), 'utf8'), /## Goals/, 'the agent’s Markdown is in the file')

  // 5. Pick up the main thread to the viewport (zero unmount), then drag the Doc panel onto it:
  //    the Doc becomes a reference chip in the main thread's composer and snaps back to where it was.
  await page.locator('.side-items').getByRole('button', { name: 'How does the toss work?', exact: true }).click()
  await settle(300)
  await page.evaluate((id) => {
    window.__mainDomRef = document.querySelector(`.rf-card[data-frame-id="${id}"]`)
  }, mainId)
  await cardById(mainId).getByRole('button', { name: /^Pick up / }).click()
  await settle(200)
  const pickedSameDom = await page.evaluate((id) => {
    const el = document.querySelector(`.rf-card[data-frame-id="${id}"]`)
    return el === window.__mainDomRef && el?.getAttribute('data-picked-up') === 'true'
  }, mainId)
  assert.equal(pickedSameDom, true, 'picking up a card does not unmount/remount its DOM node')
  await shot('picked-up')

  // Bring the doc thread (and its attached Doc panel) into view while the picked-up thread floats in the viewport.
  await page.locator('.side-items').getByRole('button', { name: /plan document/i }).first().click()
  await settle(350)
  b = await readBoard()
  if (cardOfBoard(b, docThreadId)?.activeChildId !== docData.id) {
    await cardById(docThreadId).locator('.card-subbar-overlay').getByRole('button', { name: docData.title, exact: true }).click()
    await settle(200)
  }

  const docBefore = await readBoard().then((x) => {
    const c = cardOfBoard(x, docData.id)
    return { parentId: c.parentId, x: c.x, y: c.y }
  })
  const docHeadBox = await cardById(docData.id).locator('.rf-card-head').boundingBox()
  const mainThreadBox = await cardById(mainId).locator('.card-main-col').boundingBox()
  assert.ok(docHeadBox && mainThreadBox, 'both doc panel and picked-up thread are visible on screen')

  // The floating picked-up thread can overlap the panel's left side, so grab a visible spot on the header (clear of its buttons).
  const grab = await page.evaluate(({ id, y, x0, x1 }) => {
    for (let x = x1; x > x0; x -= 12) {
      const el = document.elementFromPoint(x, y)
      if (el?.closest('.rf-card-head') && el.closest('.rf-card')?.getAttribute('data-frame-id') === id && !el.closest('button')) return x
    }
    return null
  }, { id: docData.id, y: docHeadBox.y + 14, x0: docHeadBox.x, x1: docHeadBox.x + docHeadBox.width - 8 })
  assert.ok(grab, 'doc panel header has a visible grab spot')
  await page.mouse.move(grab, docHeadBox.y + 14)
  await page.mouse.down()
  await page.mouse.move(mainThreadBox.x + mainThreadBox.width / 2, mainThreadBox.y + mainThreadBox.height / 2, { steps: 12 })
  await settle(150)
  await page.mouse.up()
  await settle(250)

  await cardById(mainId).locator('.composer-refs').getByText(docData.title).waitFor({ timeout: 5000 })
  b = await readBoard()
  const docAfter = cardOfBoard(b, docData.id)
  assert.deepEqual({ parentId: docAfter.parentId, x: docAfter.x, y: docAfter.y }, docBefore, 'dragged doc snapped back to where it was')
  await shot('drag-to-reference')

  // 6. Place the picked-up thread onto the board here (still zero unmount!).
  await cardById(mainId).getByRole('button', { name: /^Place .* here$/ }).click()
  await settle(200)
  const placedSameDom = await page.evaluate((id) => {
    const el = document.querySelector(`.rf-card[data-frame-id="${id}"]`)
    return el === window.__mainDomRef && el?.getAttribute('data-picked-up') === null
  }, mainId)
  assert.equal(placedSameDom, true, 'placing a picked-up card keeps exact same DOM node')

  // 7. Browser card + attached Terminal child: run a real shell command & verify zero unmount on sidebar toggle!
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<html><head><title>Dev Preview</title></head><body><h1>Hello Localhost</h1></body></html>')
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port

  try {
    await addFromMenu(260, 160, 'Browser')
    const urlField = page.getByLabel('URL (localhost or any website)')
    await urlField.fill(`http://127.0.0.1:${port}`)
    await page.getByRole('button', { name: 'Open', exact: true }).click()
    b = await boardWhere((x) => x.cards.some((c) => c.kind === 'browser'), 'browser card created')
    const brData = b.cards.find((c) => c.kind === 'browser')
    await settle(400)

    // Toggle browser sidebar open and attach a Terminal child!
    await cardById(brData.id).getByRole('button', { name: /^Toggle sidebar for/ }).click()
    await settle(150)
    await cardById(brData.id).getByRole('button', { name: /^Attach terminal to/ }).click()
    b = await boardWhere((x) => x.cards.some((c) => c.kind === 'terminal' && c.parentId === brData.id), 'terminal attached to browser')
    const termData = b.cards.find((c) => c.kind === 'terminal')
    await settle(250)

    // Stamp DOM identity on both Browser <webview> and Terminal card.
    await page.evaluate(
      ({ bid, tid }) => {
        window.__wvRef = document.querySelector(`.rf-card[data-frame-id="${bid}"] webview`)
        window.__termRef = document.querySelector(`.rf-card[data-frame-id="${tid}"]`)
      },
      { bid: brData.id, tid: termData.id },
    )

    // Run a real command inside the attached terminal!
    const termInput = cardById(termData.id).getByLabel('Terminal command')
    await termInput.click()
    await termInput.fill('echo browser-child-terminal-works')
    await termInput.press('Enter')
    await cardById(termData.id).getByText('browser-child-terminal-works').waitFor({ timeout: 5000 })
    await shot('browser-with-terminal')

    // Toggle browser sidebar closed & open again: verify webview AND terminal never unmounted!
    const brToggle = cardById(brData.id).getByRole('button', { name: /^Toggle sidebar for/ })
    await brToggle.click()
    await settle(150)
    await brToggle.click()
    await settle(150)
    const zeroReload = await page.evaluate(
      ({ bid, tid }) => {
        const wv = document.querySelector(`.rf-card[data-frame-id="${bid}"] webview`)
        const term = document.querySelector(`.rf-card[data-frame-id="${tid}"]`)
        return wv === window.__wvRef && term === window.__termRef
      },
      { bid: brData.id, tid: termData.id },
    )
    assert.equal(zeroReload, true, 'neither browser webview nor attached terminal unmounted')
    assert.equal(await cardById(termData.id).getByText('browser-child-terminal-works').isVisible(), true)
  } finally {
    srv.close()
  }

  // 7a. Nested subcards: X → N1 → N2 chain their panels (X | N1 | N2); hiding N1 hides N2 without remounting;
  //     deleting N1 moves N2 up onto X; pulling N2 out brings N3; "Make main" swaps N3 with N2.
  await addFromMenu(300, 300, 'Doc')
  b = await boardWhere((x) => x.cards.filter((c) => c.kind === 'doc' && !c.parentId && c.title === 'Untitled doc').length === 1, 'nesting root doc')
  const xId = b.cards.find((c) => c.kind === 'doc' && !c.parentId && c.title === 'Untitled doc').id
  const attachNoteTo = async (id) => {
    const before = (await readBoard()).cards.filter((c) => c.parentId === id).length
    const el = cardById(id)
    if (!(await el.locator('.card-subbar-overlay').count())) await el.getByRole('button', { name: /^Toggle sidebar for/ }).click()
    await el.locator('.card-subbar-overlay').getByRole('button', { name: /^Attach note to/ }).click()
    const nb = await boardWhere((x) => x.cards.filter((c) => c.parentId === id).length > before, `note attached to ${id}`)
    return nb.cards.filter((c) => c.parentId === id).sort((p, q) => q.createdAt - p.createdAt)[0].id
  }
  const n1 = await attachNoteTo(xId)
  await settle(200)
  const n2 = await attachNoteTo(n1)
  await settle(300)
  b = await readBoard()
  assert.equal(cardOfBoard(b, n2).parentId, n1, 'N2 nests under N1, not the root')
  const boxOf = (id) => cardById(id).boundingBox()
  const [bx, b1, b2] = [await boxOf(xId), await boxOf(n1), await boxOf(n2)]
  assert.ok(bx && b1 && b2, 'whole chain visible')
  assert.ok(Math.abs(b1.x - (bx.x + bx.width)) < 6, 'N1 panel rides on X right edge')
  assert.ok(Math.abs(b2.x - (b1.x + b1.width)) < 6, 'N2 panel rides on N1 right edge')
  await shot('nested-chain')

  // Hide N1 (chip in X's row) → N2 hides too; both keep their DOM nodes.
  await page.evaluate((ids) => { window.__nest = ids.map((id) => document.querySelector(`.rf-card[data-frame-id="${id}"]`)) }, [n1, n2])
  const n1Chip = cardById(xId).locator('.card-subbar-overlay .subbar-chip-main').first()
  await n1Chip.click()
  await settle(200)
  const hiddenBoth = await page.evaluate((ids) => ids.every((id, i) => {
    const el = document.querySelector(`.rf-card[data-frame-id="${id}"]`)
    return el === window.__nest[i] && getComputedStyle(el).visibility === 'hidden'
  }), [n1, n2])
  assert.equal(hiddenBoth, true, 'hiding a panel hides its open descendants without unmounting')
  await n1Chip.click()
  await settle(200)
  assert.equal(await page.evaluate((id) => getComputedStyle(document.querySelector(`.rf-card[data-frame-id="${id}"]`)).visibility, n2), 'visible')

  // Delete N1 from X's row → N2 moves up onto X.
  await cardById(xId).locator('.card-subbar-overlay').getByRole('button', { name: /^Remove / }).first().click()
  const confirmDlg = page.getByRole('dialog')
  if (await confirmDlg.count()) {
    await confirmDlg.getByText(/move.? up to its parent card/).waitFor()
    await confirmDlg.getByRole('button', { name: 'Delete' }).click()
  }
  b = await boardWhere((x) => !cardOfBoard(x, n1) && cardOfBoard(x, n2)?.parentId === xId, 'deleting N1 moves N2 up to X')

  // N2 gets its own subcard N3; promoting N2 to the board brings N3 along.
  await settle(200)
  const n3 = await attachNoteTo(n2)
  await settle(200)
  await cardById(n2).getByRole('button', { name: /^Promote .* to board$/ }).click()
  b = await boardWhere((x) => !cardOfBoard(x, n2)?.parentId && cardOfBoard(x, n3)?.parentId === n2, 'subtree comes out with N2')

  // Make main: N3 takes N2's place and size; N2 becomes N3's subcard with its panel open. Same DOM nodes.
  await settle(250)
  const n2Before = cardOfBoard(b, n2)
  await page.evaluate((ids) => { window.__mm = ids.map((id) => document.querySelector(`.rf-card[data-frame-id="${id}"]`)) }, [n2, n3])
  await cardById(n3).getByRole('button', { name: /^Make .* main$/ }).click()
  b = await boardWhere((x) => cardOfBoard(x, n2)?.parentId === n3, 'make main swaps N3 with N2')
  assert.equal(cardOfBoard(b, n3).parentId, undefined)
  assert.deepEqual([cardOfBoard(b, n3).x, cardOfBoard(b, n3).y], [n2Before.x, n2Before.y])
  assert.equal(cardOfBoard(b, n3).activeChildId, n2)
  assert.equal(await page.evaluate((ids) => ids.every((id, i) => document.querySelector(`.rf-card[data-frame-id="${id}"]`) === window.__mm[i]), [n2, n3]), true, 'make main does not remount')
  await shot('make-main')

  // 7a'. HTML widget: exec, setStatus and askAgent just work (no approval prompt).
  await addFromMenu(300, 300, 'HTML')
  b = await boardWhere((x) => x.cards.some((c) => c.kind === 'html' && c.title === 'HTML Element'), 'html card from menu')
  const htmlId = b.cards.find((c) => c.kind === 'html' && c.title === 'HTML Element').id
  const htmlEl = cardById(htmlId)
  await htmlEl.locator('.rf-card-title').first().click()
  await htmlEl.getByRole('button', { name: 'Show HTML code' }).click()
  await htmlEl.getByLabel('HTML element source').fill(`<p id="out">…</p><script>
(async () => {
  const r = await codeboard.exec('echo', ['widget-ok'])
  document.getElementById('out').textContent = r.stdout.trim()
  codeboard.setStatus({ label: r.stdout.trim(), tone: 'ok' })
  codeboard.setContext({ echoed: r.stdout.trim() })
  setTimeout(() => codeboard.askAgent('Summarize this widget'), 300)
})()
</script>`)
  await htmlEl.getByRole('button', { name: /Save & run/ }).click()
  await htmlEl.locator('.card-status-badge.tone-ok', { hasText: 'widget-ok' }).waitFor({ timeout: 15_000 })
  assert.equal(await page.getByRole('dialog').count(), 0, 'no approval dialog for exec')
  b = await boardWhere((x) => x.cards.some((c) => c.kind === 'thread' && c.parentId === htmlId && (c.props?.messages ?? []).some((m) => m.role === 'user' && m.text === 'Summarize this widget' && m.refs?.some((r) => r.id === htmlId))), 'askAgent started a thread with the widget referenced')
  assert.equal(cardOfBoard(b, htmlId).liveContext, JSON.stringify({ echoed: 'widget-ok' }))
  await idle()
  await settle(600)
  b = await readBoard()
  assert.equal(b.cards.filter((c) => c.kind === 'thread' && c.parentId === htmlId).length, 1, 'repeat askAgent calls reuse the same thread')
  await shot('widget')

  // 7b. Device card from the add menu: tooling-missing state links to Settings → Devices; otherwise pick a booted
  //     simulator, stream it, press Home, screenshot it, and drag the card into a thread so its agent drives that device.
  await addFromMenu(300, 300, 'Device')
  b = await boardWhere((x) => x.cards.some((c) => c.kind === 'device'), 'device card created')
  const devCard = b.cards.find((c) => c.kind === 'device')
  const devEl = cardById(devCard.id)
  await devEl.getByText(/Choose a device|Device tooling is missing/).first().waitFor({ timeout: 60_000 })
  if (await devEl.getByText('Device tooling is missing').count()) {
    await devEl.getByRole('button', { name: /Settings → Devices/ }).click()
    await page.getByRole('tab', { name: 'Devices', selected: true }).waitFor()
    await page.keyboard.press('Escape')
    console.log('device tooling missing on this machine: checked the missing state only')
  } else {
    await devEl.getByRole('option').first().waitFor({ timeout: 30_000 })
    const booted = devEl.locator('.device-row:has(.device-row-booted)').first()
    if (!(await booted.count())) {
      console.log('no booted simulator: checked the device picker only')
    } else {
      const deviceName = (await booted.locator('.device-row-name').innerText()).trim()
      await booted.click()
      await devEl.locator('.device-stream[data-streaming="true"]').waitFor({ timeout: 60_000 })
      await shot('device-live')
      b = await readBoard()
      const devProps = cardOfBoard(b, devCard.id).props
      assert.equal(devProps.deviceName, deviceName, 'card remembers the chosen device')
      assert.equal(devProps.platform, 'ios')
      // Stays mounted: hiding the subcard bar or moving the card keeps the same <img> stream element.
      await page.evaluate((id) => { window.__devImg = document.querySelector(`.rf-card[data-frame-id="${id}"] .device-frame`) }, devCard.id)
      await devEl.getByRole('button', { name: 'Home' }).click()
      await devEl.getByRole('button', { name: 'Screenshot' }).click()
      await boardWhere((x) => x.cards.some((c) => c.kind === 'image' && c.parentId === devCard.id), 'screenshot attached as image subcard')
      assert.equal(await page.evaluate((id) => document.querySelector(`.rf-card[data-frame-id="${id}"] .device-frame`) === window.__devImg, devCard.id), true, 'stream element survives subcard changes')

      // Drag the device card into a fresh thread → composer chip naming the device → agent gets agent-device for it.
      await addFromMenu(260, 200, 'Thread')
      await settle(250)
      const devThreadId = await page.locator('.rf-thread-card[data-active="true"]').getAttribute('data-frame-id')
      const head = await devEl.locator('.rf-card-head').boundingBox()
      const target = await cardById(devThreadId).locator('.card-main-col').boundingBox()
      const grabX = await page.evaluate(({ id, y, x0, x1 }) => {
        for (let x = x0 + 40; x < x1; x += 12) {
          const el = document.elementFromPoint(x, y)
          if (el?.closest('.rf-card-head') && el.closest('.rf-card')?.getAttribute('data-frame-id') === id && !el.closest('button')) return x
        }
        return null
      }, { id: devCard.id, y: head.y + 14, x0: head.x, x1: head.x + head.width - 8 })
      assert.ok(grabX && target, 'device header and thread visible')
      await page.mouse.move(grabX, head.y + 14)
      await page.mouse.down()
      await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 })
      await settle(150)
      await page.mouse.up()
      await cardById(devThreadId).locator('.composer-refs').getByText(devProps.deviceName).waitFor({ timeout: 5000 })
      await send(cardById(devThreadId), 'Open Settings on the simulator')
      await idle()
      b = await boardWhere((x) => {
        const t = cardOfBoard(x, devThreadId)
        return (t?.props?.messages ?? []).some((m) => m.refs?.some((r) => r.device?.id === devProps.deviceId))
      }, 'device ref saved on the message')
      const reply = (cardOfBoard(b, devThreadId).props.messages ?? []).find((m) => m.role === 'agent')
      const notice = (reply?.items ?? []).find((it) => it.id === 'mcp-server:agent_device')
      assert.ok(notice, 'agent got the agent_device MCP server')
      assert.equal(notice.detail, `ios ${devProps.deviceId}`, 'agent-device is pinned to the watched simulator')
      await shot('device-thread')
    }
  }

  // Settings → Devices shows tool versions and hub status.
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('tab', { name: 'Devices' }).click()
  await page.getByText('Device hub', { exact: true }).waitFor({ timeout: 15_000 })
  await page.getByText('expo-device-hub', { exact: true }).waitFor()
  await page.getByText('v0.26.1').waitFor()
  await page.getByRole('switch', { name: 'Let agents drive devices' }).waitFor()
  await shot('settings-devices')
  await page.keyboard.press('Escape')
  await page.getByRole('dialog', { name: 'Settings' }).waitFor({ state: 'hidden' })

  // 7d. File-backed cards: open a .md file from the right-click menu, edit it, an outside write reloads it, and an
  //     outside write while there are unsaved edits asks Reload / Keep mine. Renaming the card renames the file.
  const notesPath = join(repoPath, 'notes.md')
  await writeFile(notesPath, '# Notes\n\nFirst line from disk.\n')
  const stubOpenDialog = (paths) =>
    app.evaluate(({ dialog }, ps) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: ps })
    }, paths)
  await stubOpenDialog([notesPath])
  await addFromMenu(320, 320, 'Open file')
  b = await boardWhere((x) => x.cards.some((c) => c.props?.file === 'notes.md'), 'notes.md opened as a card')
  const notes = b.cards.find((c) => c.props?.file === 'notes.md')
  assert.equal(notes.kind, 'doc', '.md opens as a doc')
  assert.equal(notes.title, 'notes')
  assert.equal(notes.body, '', 'board.json keeps the path, not the text')
  const notesEl = cardById(notes.id)
  await notesEl.getByText('First line from disk.').waitFor()
  // Opening the same file again focuses its card instead of making a second one.
  await addFromMenu(760, 520, 'Open file')
  await settle(400)
  assert.equal((await readBoard()).cards.filter((c) => c.props?.file === 'notes.md').length, 1, 'opening a file twice reuses its card')

  const notesDisk = () => readFile(notesPath, 'utf8')
  async function diskWhere(pred, what) {
    const until = Date.now() + 8000
    for (;;) {
      const text = await notesDisk().catch(() => '')
      if (pred(text)) return text
      if (Date.now() > until) throw new Error(`notes.md never showed: ${what} (has ${JSON.stringify(text)})`)
      await settle(100)
    }
  }
  await notesEl.locator('.rf-card-title').first().click()
  await notesEl.getByText('First line from disk.').click()
  await page.keyboard.press('End')
  await page.keyboard.type(' Edited in Codeboard.')
  await diskWhere((t) => t.includes('First line from disk. Edited in Codeboard.'), 'edit saved to the file')
  assert.match(await notesDisk(), /^# Notes\n/, 'saved as Markdown')

  // An outside write (an agent's Edit tool, another editor) reloads a card with no unsaved edits.
  await settle(300)
  await writeFile(notesPath, '# Notes\n\nChanged outside.\n')
  await notesEl.getByText('Changed outside.').waitFor({ timeout: 5000 })
  assert.equal(await notesEl.getByText('Edited in Codeboard').count(), 0)

  // Unsaved edits + an outside write → Reload / Keep mine.
  await notesEl.getByText('Changed outside.').click()
  await page.keyboard.press('End')
  await page.keyboard.type(' Mine')
  await writeFile(notesPath, '# Notes\n\nTheirs.\n')
  await notesEl.getByText('Changed on disk while you were editing.').waitFor({ timeout: 5000 })
  await shot('file-conflict')
  assert.match(await notesDisk(), /Theirs/, 'a conflicted card does not overwrite the file on its own')
  await notesEl.getByRole('button', { name: 'Keep mine' }).click()
  await diskWhere((t) => t.includes('Changed outside. Mine'), 'Keep mine wrote the card’s text')
  await settle(300)
  await writeFile(notesPath, '# Notes\n\nTheirs again.\n')
  await notesEl.getByText('Theirs again.').waitFor({ timeout: 5000 })

  // Renaming the card renames its file.
  await notesEl.locator('.rf-card-head').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rename…' }).or(page.getByRole('button', { name: 'Rename…' })).first().click()
  await page.getByRole('dialog').getByLabel('Name').fill('meeting notes')
  await page.getByRole('dialog').getByRole('button', { name: 'Rename' }).click()
  b = await boardWhere((x) => cardOfBoard(x, notes.id)?.props?.file === 'meeting notes.md', 'card points at the renamed file')
  assert.equal(cardOfBoard(b, notes.id).title, 'meeting notes')
  assert.ok(existsSync(join(repoPath, 'meeting notes.md')) && !existsSync(notesPath), 'file renamed on disk')
  await notesEl.getByText('Theirs again.').waitFor()

  // A missing file shows "File missing" with Relink instead of the card disappearing.
  await rm(join(repoPath, 'meeting notes.md'))
  await notesEl.getByText('File missing').waitFor({ timeout: 5000 })
  await notesEl.getByRole('button', { name: /Relink/ }).waitFor()
  await writeFile(join(repoPath, 'meeting notes.md'), 'Back again.\n')
  await notesEl.getByText('Back again.').waitFor({ timeout: 5000 })

  // New ▸ Sheet makes an .xlsx in .codeboard/files/ and shows the grid; a PDF opens in the PDF viewer.
  await addFromMenu(320, 320, 'Sheet')
  b = await boardWhere((x) => x.cards.some((c) => c.kind === 'sheet'), 'sheet created from add menu')
  const sheetCard = b.cards.find((c) => c.kind === 'sheet')
  assert.equal(sheetCard.props?.file, '.codeboard/files/Untitled sheet.xlsx')
  assert.ok(existsSync(join(repoPath, '.codeboard', 'files', 'Untitled sheet.xlsx')))
  await cardById(sheetCard.id).locator('.sheet-grid canvas').first().waitFor({ timeout: 30_000 })
  await shot('sheet-card')

  const pdfPath = join(repoPath, 'paper.pdf')
  await writeFile(pdfPath, TINY_PDF)
  await stubOpenDialog([pdfPath])
  await addFromMenu(320, 320, 'Open file')
  b = await boardWhere((x) => x.cards.some((c) => c.kind === 'pdf'), 'pdf opened as a card')
  const pdfCard = b.cards.find((c) => c.kind === 'pdf')
  // Drawn by the pdf.js viewer: the page on a canvas, its text selectable, a thumbnail per page, and it follows the file.
  const pdfEl = cardById(pdfCard.id)
  await pdfEl.locator('.pdf-page canvas').first().waitFor({ timeout: 15_000 })
  await pdfEl.locator('.pdf-page .textLayer').getByText('Hello PDF').waitFor({ timeout: 10_000 })
  assert.equal(await pdfEl.locator('.pdf-thumb').count(), 1, 'one thumbnail for a one-page PDF')
  assert.match(await pdfEl.locator('.pdf-bar-pages').textContent(), /\/ 1/)
  const inked = await pdfEl.locator('.pdf-page canvas').first().evaluate((c) => {
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
    for (let i = 0; i < d.length; i += 4) if (d[i] < 128) return true
    return false
  })
  assert.ok(inked, 'the PDF page is drawn')
  await writeFile(pdfPath, TINY_PDF.replace('(Hello PDF)', '(Hello BOB)'))
  await pdfEl.locator('.pdf-page .textLayer').getByText('Hello BOB').waitFor({ timeout: 10_000 })
  await settle(300)
  await shot('pdf-card')

  // A Word file opens in the docx editor, opening it doesn't rewrite it, and an edit is saved back as DOCX.
  async function makeDocx(path, { styles = true } = {}) {
    const z = new JSZip()
    z.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
    z.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
    z.file('word/_rels/document.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>')
    // Word always writes styles.xml; without it SuperDoc can't export the document.
    if (styles) z.file('word/styles.xml', '<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="24"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>')
    z.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Contract terms</w:t></w:r></w:p><w:p><w:r><w:t>Paid monthly.</w:t></w:r></w:p></w:body></w:document>')
    await writeFile(path, await z.generateAsync({ type: 'nodebuffer' }))
    return readFile(path)
  }
  async function openDocx(path, file, before) {
    await stubOpenDialog([path])
    await addFromMenu(320, 320, 'Open file')
    const board = await boardWhere((x) => x.cards.some((c) => c.props?.file === file), `${file} opened as a card`)
    const card = board.cards.find((c) => c.props?.file === file)
    assert.equal(card.kind, 'docx')
    const el = cardById(card.id)
    await el.locator('.docx-page').getByText('Paid monthly.').first().waitFor({ timeout: 30_000 })
    await settle(2000)
    assert.ok((await readFile(path)).equals(before), `opening ${file} does not rewrite it`)
    await el.locator('.rf-card-title').first().click()
    await el.locator('.docx-page').getByText('Paid monthly.').first().click()
    await page.keyboard.press('End')
    await page.keyboard.type(' Net 30.')
    return el
  }
  const docxXml = (path) => readFile(path).then((buf) => JSZip.loadAsync(buf)).then((z) => z.file('word/document.xml')?.async('string')).catch(() => '')
  const docxPath = join(repoPath, 'terms.docx')
  const docxBefore = await makeDocx(docxPath)
  await openDocx(docxPath, 'terms.docx', docxBefore)
  {
    const until = Date.now() + 10_000
    for (;;) {
      const xml = await docxXml(docxPath)
      if (xml && xml.includes('Net 30.') && xml.includes('Contract terms')) break
      if (Date.now() > until) throw new Error('docx edit never reached the file')
      await settle(200)
    }
  }
  assert.ok(!(await readFile(docxPath)).equals(docxBefore))
  await shot('docx-card')

  // If the editor can't export a file it must say so, not write the old bytes back over the edit.
  const brokenPath = join(repoPath, 'broken.docx')
  const brokenBefore = await makeDocx(brokenPath, { styles: false })
  const errorsBefore = errors.length
  const brokenEl = await openDocx(brokenPath, 'broken.docx', brokenBefore)
  await brokenEl.getByRole('alert').getByText(/Couldn't save: the Word editor couldn't write this file/).waitFor({ timeout: 10_000 })
  assert.ok((await readFile(brokenPath)).equals(brokenBefore), 'a failed export leaves the file as it was')
  // Remove the broken card: it keeps the unsaved edit and would retry (and fail) the export when it unmounts.
  {
    const brokenId = await brokenEl.getAttribute('data-frame-id')
    await brokenEl.getByRole('button', { name: /^Delete / }).click()
    const dlg = page.getByRole('dialog')
    if (await dlg.count()) await dlg.getByRole('button', { name: 'Delete' }).click()
    await boardWhere((x) => !x.cards.some((c) => c.id === brokenId), 'broken docx card removed')
    await settle(800)
  }
  // SuperDoc logs the export failure to the console; that one is expected.
  const exportErrors = errors.splice(errorsBefore)
  assert.ok(exportErrors.every((e) => /reading 'elements'/.test(e)), `unexpected errors: ${exportErrors.join('; ')}`)

  // 7e. Images. A reply's screenshot dragged out is an image card on the same file (no copy); its heading's section
  //     dragged out is one Markdown doc whose image link works; a circle drawn with the board's ellipse tool is the
  //     image card's own mark; Flatten writes a new PNG with it (the original untouched); dragging the marked image
  //     into a thread sends the marked copy; Edit image saves an edited copy as a new file.
  const shotThread = await rightClickNewThread(320, 320, 'Show me a screenshot of the login page')
  const shotThreadId = await shotThread.getAttribute('data-frame-id')
  await idle()
  const shotThreadEl = cardById(shotThreadId)
  const loginPath = join(repoPath, 'screens', 'login.png')
  const loginBefore = await readFile(loginPath)
  const imgLoaded = (sel, width = 320) =>
    page.waitForFunction(({ s, width }) => {
      const img = document.querySelector(s)
      return Boolean(img?.complete && img.naturalWidth === width)
    }, { s: sel, width }, { timeout: 10_000 })
  await imgLoaded(`.rf-card[data-frame-id="${shotThreadId}"] .msg.agent img[alt="Login screen"]`)

  // Pick blocks in the reply (a click), then press on them and drag them onto bare board. A dropped card is selected,
  // which brings it to the front.
  async function dragOutOfReply(target) {
    const paneBox = await pane().boundingBox()
    const to = await emptyPanePoint({ x: paneBox.width - 220, y: 200 })
    await target.click()
    await settle(150)
    const box = await target.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(paneBox.x + to.x, paneBox.y + to.y, { steps: 14 })
    await settle(120)
    await page.mouse.up()
    await settle(300)
  }

  // One image → an image card on the reply's file.
  await dragOutOfReply(shotThreadEl.locator('.msg.agent img[alt="Login screen"]'))
  b = await boardWhere((x) => x.cards.some((c) => c.kind === 'image' && c.props?.file === 'screens/login.png'), 'image card on the reply’s own file')
  const imgCard = b.cards.find((c) => c.kind === 'image' && c.props?.file === 'screens/login.png')
  assert.equal(imgCard.title, 'Login screen')
  assert.equal(imgCard.asset, undefined, 'a picture in the project is used where it is, not copied')
  const imgEl = cardById(imgCard.id)
  await imgLoaded(`.rf-card[data-frame-id="${imgCard.id}"] .image-stage img`)
  await shot('image-dragged-out')

  // The heading's section (heading, picture, text) → one Markdown doc whose relative link shows the picture.
  const cardsBefore = new Set((await readBoard()).cards.map((c) => c.id))
  await dragOutOfReply(shotThreadEl.locator('.msg.agent h2', { hasText: 'Login screen' }))
  b = await boardWhere((x) => x.cards.some((c) => !cardsBefore.has(c.id) && c.kind === 'doc' && c.props?.file), 'section dropped as one doc with a file')
  const newCards = b.cards.filter((c) => !cardsBefore.has(c.id))
  assert.equal(newCards.length, 1, 'text and image together make one card')
  const sectionDoc = newCards[0]
  assert.match(sectionDoc.props.file, /^\.codeboard\/files\/.+\.md$/)
  const sectionMd = await readFile(join(repoPath, sectionDoc.props.file), 'utf8')
  assert.match(sectionMd, /!\[Login screen\]\(\.\.\/\.\.\/screens\/login\.png\)/, `image linked relative to the doc: ${sectionMd}`)
  assert.match(sectionMd, /The submit button overlaps the footer\./)
  await imgLoaded(`.rf-card[data-frame-id="${sectionDoc.id}"] .doc-editor-body img`)
  await shot('section-doc-with-image')

  // Draw a circle on the image card with the board's ellipse tool: it's stored on the card, in image space.
  await page.locator('.side-items').getByRole('button', { name: 'Login screen', exact: true }).first().click()
  await settle(500)
  const drawingsBefore = (await readBoard()).drawings.length
  const stage = await imgEl.locator('.image-stage').boundingBox()
  const topIsImage = await page.evaluate(({ x, y, id }) => document.elementFromPoint(x, y)?.closest('[data-annotate-card]')?.getAttribute('data-annotate-card') === id, {
    x: stage.x + stage.width / 2,
    y: stage.y + stage.height / 2,
    id: imgCard.id,
  })
  assert.ok(topIsImage, 'the image card is on top where the circle is drawn')
  await page.getByRole('button', { name: 'Draw ellipse' }).click()
  await page.mouse.move(stage.x + stage.width * 0.25, stage.y + stage.height * 0.25)
  await page.mouse.down()
  await page.mouse.move(stage.x + stage.width * 0.75, stage.y + stage.height * 0.75, { steps: 10 })
  await page.mouse.up()
  b = await boardWhere((x) => (cardOfBoard(x, imgCard.id)?.props?.annotations ?? []).length === 1, 'circle stored on the image card')
  const mark = cardOfBoard(b, imgCard.id).props.annotations[0]
  assert.equal(mark.kind, 'ellipse')
  for (const [k, want] of [['x', 0.25], ['y', 0.25], ['w', 0.5], ['h', 0.5]]) assert.ok(Math.abs(mark[k] - want) < 0.03, `mark ${k} in image space: ${JSON.stringify(mark)}`)
  assert.equal(b.drawings.length, drawingsBefore, 'the circle is the card’s mark, not a board drawing')
  await imgEl.locator('svg.image-marks ellipse').waitFor()
  await shot('image-marked')

  // Flatten → New card: a new PNG with the circle drawn in; the original file is unchanged.
  await imgEl.locator('.rf-card-title').first().click()
  await imgEl.getByRole('button', { name: 'Flatten' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'New card' }).click()
  b = await boardWhere((x) => x.cards.some((c) => c.kind === 'image' && /^\.codeboard\/assets\/login marked\.png$/.test(c.props?.file ?? '')), 'flattened copy on a new card')
  const flatCard = b.cards.find((c) => c.kind === 'image' && c.props?.file === '.codeboard/assets/login marked.png')
  assert.equal(flatCard.props.annotations, undefined, 'the copy has the marks in its pixels, not as marks')
  assert.equal(cardOfBoard(b, imgCard.id).props.annotations.length, 1, 'the original card keeps its marks')
  assert.ok((await readFile(loginPath)).equals(loginBefore), 'flattening never writes the original')
  const pixel = (buf, x, y) =>
    page.evaluate(async ({ b64, x, y }) => {
      const img = new Image()
      img.src = `data:image/png;base64,${b64}`
      await img.decode()
      const c = document.createElement('canvas')
      c.width = img.naturalWidth
      c.height = img.naturalHeight
      const ctx = c.getContext('2d')
      ctx.drawImage(img, 0, 0)
      return { size: [c.width, c.height], rgb: [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)] }
    }, { b64: buf.toString('base64'), x, y })
  const flatPng = await readFile(join(repoPath, '.codeboard', 'assets', 'login marked.png'))
  const onCircle = await pixel(flatPng, 80, 100)
  assert.deepEqual(onCircle.size, [320, 200], 'flattened at the picture’s natural size')
  assert.ok(onCircle.rgb[0] > 200 && onCircle.rgb[2] < 160, `the circle's stroke is in the pixels: ${onCircle.rgb}`)
  assert.deepEqual((await pixel(loginBefore, 80, 100)).rgb, [232, 232, 236], 'the original has no circle there')
  await shot('image-flattened')

  // Drag the marked image card into the screenshot thread (the image picked up, so it floats over the board while the
  // thread is brought into view): the agent gets the marked copy and the original. Flatten moved the view to the new
  // card, so bring the original back into view first.
  await page.locator('.side-items').getByRole('button', { name: 'Login screen', exact: true }).first().click()
  await settle(500)
  await imgEl.getByRole('button', { name: /^Pick up / }).click()
  await settle(200)
  await page.locator('.side-items').getByRole('button', { name: 'Show me a screenshot of the login page', exact: true }).first().click()
  await settle(500)
  const imgHead = await imgEl.locator('.rf-card-head').boundingBox()
  const threadCol = await shotThreadEl.locator('.card-main-col').boundingBox()
  assert.ok(imgHead && threadCol, 'image card and thread both on screen')
  const imgGrab = await page.evaluate(({ id, y, x0, x1 }) => {
    for (let x = x1; x > x0; x -= 12) {
      const el = document.elementFromPoint(x, y)
      if (el?.closest('.rf-card-head') && el.closest('.rf-card')?.getAttribute('data-frame-id') === id && !el.closest('button')) return x
    }
    return null
  }, { id: imgCard.id, y: imgHead.y + 14, x0: imgHead.x, x1: imgHead.x + imgHead.width - 8 })
  assert.ok(imgGrab, 'image card header has a visible grab spot')
  await page.mouse.move(imgGrab, imgHead.y + 14)
  await page.mouse.down()
  await page.mouse.move(threadCol.x + threadCol.width / 2, threadCol.y + threadCol.height / 2, { steps: 12 })
  await settle(150)
  await page.mouse.up()
  await shotThreadEl.locator('.composer-refs').getByText('Login screen').waitFor({ timeout: 5000 })
  await send(shotThreadEl, 'Fix what I circled')
  await idle()
  const markedReply = shotThreadEl.locator('.msg.agent', { hasText: 'Looked at the marked copy' })
  await markedReply.waitFor({ timeout: 10_000 })
  const markedName = /marked copy (\S+\.png)/.exec(await markedReply.innerText())?.[1]
  assert.match(markedName ?? '', /^login-marked-[0-9a-f]{8}\.png$/, `marked copy named after the picture: ${markedName}`)
  assert.ok(existsSync(join(repoPath, '.codeboard', 'assets', markedName)), 'the marked copy is in the board’s assets')
  assert.ok((await readFile(loginPath)).equals(loginBefore), 'sending never writes the original')
  await shot('marked-image-sent')
  await imgEl.getByRole('button', { name: /^Place .* here$/ }).click()
  await settle(200)

  // Edit image → rotate a quarter turn, black & white → Save as new file: the card shows "login edited.png"; the
  // original stays.
  await page.locator('.side-items').getByRole('button', { name: 'Login screen', exact: true }).first().click()
  await settle(500)
  await imgEl.locator('.rf-card-title').first().click()
  await imgEl.getByRole('button', { name: 'Edit image' }).click()
  const editor = page.getByRole('dialog', { name: 'Edit Login screen' })
  await editor.locator('.image-editor-body .cropper-crop-box').waitFor({ timeout: 15_000 })
  await editor.getByRole('button', { name: 'Rotate right' }).click()
  await editor.getByLabel('Filter').selectOption({ label: 'Black & white' })
  await settle(400)
  await shot('image-editor')
  await editor.getByRole('button', { name: 'Save as new file' }).click()
  await editor.waitFor({ state: 'hidden', timeout: 10_000 })
  b = await boardWhere((x) => cardOfBoard(x, imgCard.id)?.props?.file === 'screens/login edited.png', 'card shows the edited copy')
  // Turned a quarter right, the 320×200 picture is 200×320 and the button (x 100–220, y 140–176) lands at x 24–59.
  const edited = await pixel(await readFile(join(repoPath, 'screens', 'login edited.png')), 40, 160)
  assert.deepEqual(edited.size, [200, 320], 'rotated a quarter turn')
  const [r, g, bl] = edited.rgb
  assert.ok(r < 90 && Math.abs(r - g) <= 2 && Math.abs(g - bl) <= 2, `the button, now grey: ${edited.rgb}`)
  assert.ok((await readFile(loginPath)).equals(loginBefore), 'saving as a new file leaves the original alone')
  await imgLoaded(`.rf-card[data-frame-id="${imgCard.id}"] .image-stage img`, 200)

  // 8. Restart Electron and verify board persistence.
  await app.close()
  // Quitting stops the device hub and removes its record.
  assert.equal(existsSync(join(data, 'devices', 'hub.json')), false, 'device hub stopped on quit')
  await launch()
  await cardById(mainId).waitFor({ timeout: 10_000 })
  // File cards come back pointing at their files, with the text read from disk.
  await cardById(notes.id).getByText('Back again.').waitFor({ timeout: 10_000 })
  assert.equal(cardOfBoard(await readBoard(), notes.id).body, '')
  assert.equal(await page.locator('.react-flow__edge').count(), 0, 'zero edges after restart')
  assert.deepEqual(errors, [], `unexpected console/page errors: ${errors.join('; ')}`)
  console.log('ALL DESKTOP CHECKS PASSED')
} finally {
  if (app) await app.close().catch(() => {})
  await rm(data, { recursive: true, force: true }).catch(() => {})
  await rm(workspaceParent, { recursive: true, force: true }).catch(() => {})
}
