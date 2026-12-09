// End-to-end Electron Playwright test for the unified CardStage architecture:
// - Zero board relationship lines/edges
// - Thread as a first-class card type alongside Doc, HTML, Browser, Terminal, Media
// - Standardized attached sidebar toggle on all card types (persists open on deselect)
// - Zero unmount/remount across sidebar collapse/expand, child promotion, and viewport Pickup/Place
// - Dragging a Doc card onto a Thread card creates a sidebar reference and snaps the Doc back
// - Browser card with an attached Terminal child running real shell commands
// - Persistence across app restart
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron } from 'playwright-core'

const data = await mkdtemp(join(tmpdir(), 'codeboard-desktop-'))
const workspaceParent = await mkdtemp(join(tmpdir(), 'codeboard-repos-'))
const repoPath = join(workspaceParent, 'life-repo')
const shots = process.env.CODEBOARD_SHOTS
if (shots) await mkdir(shots, { recursive: true })

const env = { ...process.env, CODEBOARD_DATA_DIR: data, CODEBOARD_AGENT: 'fake', CODEBOARD_AGENT_RUN_MS: '180' }
delete env.ELECTRON_RUN_AS_NODE

const errors = []
let app
let page
let step = 0

async function launch() {
  app = await _electron.launch({ args: ['.'], env })
  page = await app.firstWindow()
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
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

async function rightClickNewThread(x, y, text) {
  const before = await page.locator('.rf-thread-card').count()
  await pane().click({ button: 'right', position: { x, y } })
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
  await page.getByText(/Right-click to start a thread/).waitFor()
  await boardWhere((b) => b.version === 5, 'initial v5 board.json saved')
  assert.equal(await page.locator('.react-flow__edge').count(), 0, 'no board relationship edges')

  // 2. Configure provider.
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('dialog', { name: 'Settings' }).waitFor()
  await page.getByRole('button', { name: 'Add provider' }).click()
  await page.locator('.connform').getByRole('button', { name: 'Add connection' }).click()
  await page.getByRole('dialog', { name: 'Settings' }).waitFor({ state: 'hidden' })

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
  await page.getByRole('button', { name: 'Add thread card' }).click()
  await settle(200)
  const docThread = page.locator('.rf-thread-card[data-active="true"]')
  const docThreadId = await docThread.getAttribute('data-frame-id')
  await send(docThread, 'Write a plan document for the toss')
  await idle()
  b = await boardWhere((x) => x.cards.some((c) => c.kind === 'doc'), 'doc created from thread')
  const docData = b.cards.find((c) => c.kind === 'doc')
  assert.ok(docData, 'doc card created')
  assert.equal(docData.parentId, docThreadId, 'agent-created doc is attached to the thread that made it')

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
    await page.getByRole('button', { name: 'Add browser card' }).click()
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

  // 8. Restart Electron and verify board persistence.
  await app.close()
  await launch()
  await cardById(mainId).waitFor({ timeout: 10_000 })
  assert.equal(await page.locator('.react-flow__edge').count(), 0, 'zero edges after restart')
  assert.deepEqual(errors, [], `unexpected console/page errors: ${errors.join('; ')}`)
  console.log('ALL DESKTOP CHECKS PASSED')
} finally {
  if (app) await app.close().catch(() => {})
  await rm(data, { recursive: true, force: true }).catch(() => {})
  await rm(workspaceParent, { recursive: true, force: true }).catch(() => {})
}
