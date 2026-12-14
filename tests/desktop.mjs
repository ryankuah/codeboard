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
// What a card shows: its kind, or for a file card its viewer (the chosen one, else the default for the extension).
const VIEWER_BY_EXT = { md: 'doc', markdown: 'doc', txt: 'doc', pdf: 'pdf', xlsx: 'sheet', csv: 'sheet', docx: 'docx', pptx: 'slides', png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', mp4: 'video', mov: 'video', webm: 'video', mp3: 'audio', wav: 'audio' }
const kindOf = (c) => {
  if (c.kind !== 'file') return c.kind
  if (c.props?.viewer) return c.props.viewer
  const name = c.props?.file ?? c.asset ?? ''
  return VIEWER_BY_EXT[name.split('.').pop().toLowerCase()] ?? 'code'
}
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
  if (await box.locator('.ref-pill').count()) {
    await box.press('Control+End')
    await page.keyboard.insertText(text)
  } else await box.fill(text)
  await box.press('Enter')
}

// Deselecting a focused card can animate back to the previous board view. Wait for that
// move to finish before positioning the pointer and measuring whether the wheel moves the board.
async function centerInactive(card) {
  await pane().click({ position: await emptyPanePoint({ x: 40, y: 60 }) })
  await page.locator('.rf-board.is-moving').waitFor({ state: 'hidden' })
  const id = await card.getAttribute('data-frame-id')
  await page.evaluate(id => window.__codeboardCamera.fit([id], { padding: 90, maxZoom: 0.8, top: 70 }), id)
  await settle()
  assert.equal(await card.getAttribute('data-active'), null)
}

// Select a substring in the document that owns the node, including sandboxed widget frames.
// The context click itself goes through Chromium so the viewer and board both see the real event.
async function rightClickPassage(locator, text, frame) {
  const position = await locator.evaluate((el, text) => {
    const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
      const start = node.data.indexOf(text)
      if (start < 0) continue
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, start + text.length)
      getSelection().removeAllRanges()
      getSelection().addRange(range)
      const box = el.getBoundingClientRect()
      const r = range.getClientRects()[0]
      return { x: (r.left + r.width / 2 - box.left), y: (r.top + r.height / 2 - box.top), w: box.width, h: box.height }
    }
    throw new Error('missing selection: ' + text)
  }, text)
  if (frame) {
    // Playwright reports child frame coordinates before the board's scale transform.
    const outer = await frame.boundingBox()
    const point = await locator.evaluate((el, pos) => {
      const r = el.getBoundingClientRect()
      return { x: (r.left + pos.x) / innerWidth, y: (r.top + pos.y) / innerHeight }
    }, position)
    await page.mouse.click(outer.x + point.x * outer.width, outer.y + point.y * outer.height, { button: 'right' })
    return
  }
  const bounds = await locator.boundingBox()
  await page.mouse.click(bounds.x + position.x * bounds.width / position.w, bounds.y + position.y * bounds.height / position.h, { button: 'right' })
}

async function expectSelectionFork(source, quote) {
  const sourceId = await source.getAttribute('data-frame-id')
  const b = await boardWhere(b => {
    const childId = cardOfBoard(b, sourceId)?.activeChildId
    return childId && cardOfBoard(b, childId)?.props?.forkOf?.quote === quote
  }, 'fork of ' + quote)
  const child = cardOfBoard(b, cardOfBoard(b, sourceId).activeChildId)
  assert.deepEqual(child.props.messages, [], 'right-click does not send a message')
  assert.equal(child.parentId, sourceId)
  const fork = cardById(child.id)
  await fork.locator('.message-editor:focus').waitFor()
  assert.equal(await fork.locator('.fork-selection').textContent(), quote)
  return fork
}

async function checkWidgetEmbeds() {
  await addFromMenu(220, 150, 'HTML')
  const widget = page.locator('.rf-card.kind-html[data-active="true"]').first()
  await widget.waitFor()
  const id = await widget.getAttribute('data-frame-id')
  const html = cardById(id)
  const code = html.getByRole('button', { name: 'Show HTML code' })
  const save = html.getByRole('button', { name: /Save & run/ })
  await code.click()
  const source = html.getByLabel('HTML element source')
  await source.fill('<h3>Workspace</h3>')
  await source.press('Control+End')
  await html.getByLabel('Insert card').selectOption('doc')
  await source.getByText(/codeboard-card/).first().waitFor()
  await source.fill(`<style>codeboard-card {height:180px} codeboard-card[kind=thread] {height:260px;margin-top:12px}</style>
    <codeboard-card key="notes" kind="doc" title="Notes">Original notes</codeboard-card>
    <div id="chat"></div><script>codeboard.embedCard(document.querySelector('#chat'), {key:'chat',kind:'thread'})</script>`)
  await save.click()
  const embedded = page.locator(`[data-embedded="${id}"]`)
  const doc = embedded.locator('.rf-card.kind-doc')
  const chat = embedded.locator('.rf-card.kind-thread')
  await doc.getByText('Original notes').first().waitFor()
  await chat.waitFor()
  await settle()
  await shot('embedded-workspace')
  const docId = await doc.getAttribute('data-frame-id')
  const chatId = await chat.getAttribute('data-frame-id')
  await doc.getByText('Original notes').first().click()
  await doc.getByLabel('Document text').fill('Edited inside the widget')
  await chat.getByLabel('Message', { exact: true }).click()
  await send(chat, 'Embedded chat request')
  await chat.locator('.msg.agent').waitFor()
  await idle()
  await chat.getByLabel('Message', { exact: true }).fill('Persistent draft')
  await html.locator('.rf-card-head').first().click()
  await code.click()
  await embedded.first().waitFor({ state: 'detached' })
  await save.click()
  await doc.getByText('Edited inside the widget').first().waitFor()
  assert.equal(await doc.getAttribute('data-frame-id'), docId)
  assert.equal(await chat.getAttribute('data-frame-id'), chatId)
  assert.equal(await chat.getByLabel('Message', { exact: true }).innerText(), 'Persistent draft')
  assert.equal(await chat.locator('.msg.agent').count(), 1)
  const board = await boardWhere(b => cardOfBoard(b, chatId)?.props.draft?.text === 'Persistent draft', 'saved embedded draft')
  assert.equal(board.cards.filter(c => c.parentId === id).length, 2)
  await shot('embedded-edits')
  // An existing card returns to its normal placement when the widget stops displaying it.
  await code.click()
  await source.fill(`<div style="height:650px">Scroll down</div><codeboard-card card-id="${chatId}"></codeboard-card>`)
  await save.click()
  const frame = html.frameLocator('iframe.el-iframe')
  await frame.getByText('Scroll down').waitFor()
  await settle()
  await chat.waitFor({ state: 'hidden' })
  await frame.locator('body').evaluate(() => window.scrollTo(0, 9999))
  await chat.waitFor()
  assert.equal(await chat.getAttribute('data-frame-id'), chatId)
  assert.equal(await chat.getByLabel('Message', { exact: true }).innerText(), 'Persistent draft')
  await shot('embedded-scrolled')
  const inline = await rightClickNewThread(240, 140, 'test inline embed')
  const inlineId = await inline.getAttribute('data-frame-id')
  await idle()
  const note = page.locator(`[data-embedded="${inlineId}"] .rf-card.kind-doc`)
  await note.getByText('Inline notes').first().waitFor()
  await settle()
  await note.getByText('Inline notes').first().click()
  await note.getByLabel('Document text').fill('Edited inline')
  await shot('embedded-inline')
}

async function checkProviderPanel() {
  const chat = await rightClickNewThread(240, 140)
  await settle(450)
  const trigger = chat.getByRole('button', { name: 'Model selector' })
  const panel = page.getByRole('dialog', { name: 'Model selector' })
  const window = await app.browserWindow(page)
  const original = await window.evaluate(win => win.getBounds())
  async function place(x, y) {
    await trigger.evaluate((button, { x, y }) => {
      const cam = globalThis.__codeboardCamera
      const vp = cam.get()
      const r = button.getBoundingClientRect()
      cam.set({ ...vp, x: vp.x + x - r.right, y: vp.y + y - r.top - r.height / 2 })
    }, { x, y })
    await settle(160)
  }
  async function checkBounds() {
    const bounds = await panel.evaluate(el => {
      const r = el.getBoundingClientRect()
      const controls = ['.model-search', '.model-thinking-head', '.model-panel-footer']
      return {
        margins: [r.left, r.top, innerWidth - r.right, innerHeight - r.bottom],
        fits: controls.every(selector => {
          const rect = el.querySelector(selector).getBoundingClientRect()
          return rect.top >= r.top && rect.bottom <= r.bottom && rect.height > 0
        }),
      }
    })
    assert.ok(bounds.margins.every(n => n >= 11), JSON.stringify(bounds))
    assert.ok(bounds.fits, 'model search, thinking header and footer remain visible')
  }
  try {
    await page.evaluate(() => globalThis.__codeboardCamera.set({ x: 50, y: 20, zoom: 0.55 }))
    await settle(200)
    await place(880, 340)
    await trigger.click()
    await panel.waitFor()
    await checkBounds()
    await shot('provider-panel')
    await window.evaluate(win => win.setSize(840, 630))
    await settle(300)
    await checkBounds()
    await place(450, 315)
    await checkBounds()
    // Exercise a catalog taller than either side of this window, even with the small fake provider.
    const models = panel.getByRole('listbox', { name: 'Models' })
    await models.evaluate(list => {
      const row = list.querySelector('.model-row')
      for (let i = 0; i < 20; i++) list.append(row.cloneNode(true))
      list.scrollTop = list.scrollHeight
    })
    assert.ok(await models.evaluate(list => list.scrollTop > 0), 'long model catalog scrolls inside the panel')
    await checkBounds()
    await shot('provider-panel-compact')
    const high = panel.getByRole('radio', { name: 'High', exact: true })
    await high.click()
    await panel.waitFor({ state: 'hidden' })
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
    await trigger.click()
    assert.equal(await high.getAttribute('aria-checked'), 'true')
    await place(810, 90)
    await checkBounds()
    assert.ok((await panel.boundingBox()).y > (await trigger.boundingBox()).y)
    await place(810, 570)
    await checkBounds()
    const rect = await panel.boundingBox()
    assert.ok(rect.y + rect.height < (await trigger.boundingBox()).y)
    await high.press('Enter')
    await panel.waitFor({ state: 'hidden' })
  } finally {
    await window.evaluate((win, bounds) => win.setBounds(bounds), original)
  }
}

async function checkSlashCommands() {
  const dir = join(repoPath, '.agents', 'skills', 'fixture')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), '---\nname: test-skill\ndescription: Inspect a test fixture\n---\nRead the fixture.')
  const chat = await rightClickNewThread(240, 140, 'Ordinary first message')
  const id = await chat.getAttribute('data-frame-id')
  await idle()
  await settle()
  const box = chat.getByLabel('Message', { exact: true })
  const list = page.getByRole('listbox', { name: 'Chat commands' })
  await box.fill('/')
  await list.waitFor()
  await shot('slash-commands')
  await box.press('Escape')
  await list.waitFor({ state: 'hidden' })
  await box.fill('/sk')
  await box.press('Tab')
  await list.getByText('/test-skill').click()
  await page.keyboard.insertText('check it')
  await box.press('Enter')
  const before = await boardWhere(b => cardOfBoard(b, id)?.props.messages.length === 4, 'skill request')
  const props = cardOfBoard(before, id).props
  assert.equal(props.messages[2].text, '/skill test-skill check it')
  assert.equal(props.messages[2].skillPaths[0], join(dir, 'SKILL.md'))
  await idle()
  await send(chat, '/history')
  await boardWhere(b => cardOfBoard(b, id)?.props.hideWorkHistory, 'hidden history')
  await send(chat, '/clear')
  const dialog = page.getByRole('dialog').filter({ hasText: 'Clear thread history?' })
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  assert.equal(await chat.locator('.msg.agent').count(), 2)
  await send(chat, '/clear')
  await dialog.getByRole('button', { name: 'Clear history' }).click()
  await boardWhere(b => cardOfBoard(b, id)?.props.messages.length === 0, 'cleared history')
  await send(chat, 'Fresh chat')
  await idle()
  const after = await boardWhere(b => cardOfBoard(b, id)?.props.messages.length === 2 && cardOfBoard(b, id).props.agentThread, 'new session')
  assert.notEqual(cardOfBoard(after, id).props.agentThread, props.agentThread)
  await send(chat, '/attach')
  await chat.getByRole('menu', { name: 'Reference elements' }).waitFor()
  await box.press('Escape')
  await box.click()
  await send(chat, 'ask question')
  await chat.getByText('Which styling system should we use?').waitFor()
  await send(chat, '/clear')
  assert.equal(await dialog.count(), 0)
  await send(chat, '/stop')
  await chat.getByText('Stopped.', { exact: true }).waitFor()
  await send(chat, '/fork')
  const fork = page.locator('.rf-thread-card.is-fork[data-active="true"]').first()
  await fork.locator('.rf-fork-quote').waitFor()
  await send(fork, '/test-skill from fork')
  await idle()
  const forkId = await fork.getAttribute('data-frame-id')
  await boardWhere(b => cardOfBoard(b, forkId)?.props.messages[0]?.skillPaths?.[0] === join(dir, 'SKILL.md'), 'fork skill')
  await send(fork, '/new')
  const fresh = page.locator('.rf-thread-card[data-active="true"]:not(.is-fork)').first()
  await fresh.waitFor()
  assert.notEqual(await fresh.getAttribute('data-frame-id'), id)
  assert.equal(await fresh.locator('.msg').count(), 0)
}

async function checkSelectionForks() {
  const chat = await rightClickNewThread(160, 160, 'Explain these selected words please')
  await idle()
  await settle()
  await rightClickPassage(chat.locator('.msg.user p'), 'selected words')
  const fork = await expectSelectionFork(chat, 'selected words')
  await send(fork, 'Explain')
  await idle()
  await fork.locator('.msg.agent').filter({ hasText: 'About “selected words”' }).waitFor()
  await settle()
  await rightClickPassage(fork.locator('.msg.agent .msg-body'), 'Smallest change first')
  await expectSelectionFork(fork, 'Smallest change first')
  await shot('nested-selection')

  await addFromMenu(220, 150, 'HTML')
  const widget = page.locator('.rf-card.kind-html[data-active="true"]').first()
  await widget.waitFor()
  const html = cardById(await widget.getAttribute('data-frame-id'))
  await html.getByRole('button', { name: 'Show HTML code' }).click()
  await html.getByLabel('HTML element source').fill('<p id="passage">Before **literal text** after</p>')
  await html.getByRole('button', { name: /Save & run/ }).click()
  const passage = html.frameLocator('iframe.el-iframe').locator('#passage')
  await passage.waitFor()
  await settle()
  await rightClickPassage(passage, '**literal text**', html.locator('iframe.el-iframe'))
  const widgetFork = await expectSelectionFork(html, '**literal text**')
  await shot('widget-selection')
  await send(widgetFork, 'test inline selection')
  await idle()
  const inline = widgetFork.locator('.live-widget-frame')
  const content = inline.contentFrame().locator('p')
  await content.waitFor()
  await settle()
  await rightClickPassage(content, 'inline passage', inline)
  await expectSelectionFork(widgetFork, 'inline passage')
}

async function checkCardScrolling(chat) {
  const camera = () => page.evaluate(() => window.__codeboardCamera.get())
  const wheelOver = async (locator, dx, dy) => {
    const bounds = await locator.boundingBox()
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
    await page.mouse.wheel(dx, dy)
    await settle(300)
  }
  const top = (locator) => locator.evaluate(el => el.scrollTop)
  await send(chat, 'Check wrapping https://example.com/?tracking=' + 'x'.repeat(420))
  const body = chat.locator('.chat-scroll')
  await body.locator('.msg.agent').last().locator('pre').waitFor()
  await idle()
  await centerInactive(chat)
  assert.ok(await chat.getByLabel('Message', { exact: true }).isVisible(), 'empty composer remains visible when deselected')
  assert.ok(await chat.getByRole('button', { name: 'Send', exact: true }).isVisible())
  const cardHeight = (await chat.boundingBox()).height
  await body.evaluate(el => { el.scrollTop = el.scrollHeight })
  const before = await camera()
  const end = await top(body)
  await wheelOver(body, 0, -250)
  assert.ok(await top(body) < end, 'inactive chat scrolls without selection')
  await wheelOver(body, 200, 0)
  assert.equal(await body.evaluate(el => el.scrollLeft), 0)
  assert.deepEqual(await camera(), before)
  assert.equal(await chat.getAttribute('data-active'), null)
  const checkWidths = async () => {
    const overflow = await body.evaluate(el => [el, ...el.querySelectorAll('.msg.user, .msg.user p, .rich-table-wrap, pre, .rich-body')]
      .filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className || node.tagName))
    assert.deepEqual(overflow, [], 'thread content fits within its container')
  }
  await checkWidths()
  await body.locator('.msg.user').last().evaluate(el => el.scrollIntoView({ block: 'start' }))
  await shot('wrapped-thread')
  await chat.locator('.rf-card-head').click({ position: { x: 12, y: 12 } })
  await settle()
  assert.equal(await chat.getAttribute('data-active'), 'true')
  assert.equal((await chat.boundingBox()).height, cardHeight, 'selecting a chat does not resize it')
  await checkWidths()

  const path = join(repoPath, 'scroll-test.md')
  await writeFile(path, 'Scrollable document.\n\n'.repeat(100))
  await app.evaluate(({ dialog }, p) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] }) }, path)
  await addFromMenu(250, 180, 'Open file')
  const board = await boardWhere(b => b.cards.some(c => c.props?.file === 'scroll-test.md'), 'long document')
  const doc = cardById(board.cards.find(c => c.props?.file === 'scroll-test.md').id)
  const preview = doc.locator('.rf-doc-preview')
  await preview.waitFor()
  await centerInactive(doc)
  const docView = await camera()
  await wheelOver(preview, 0, 230)
  const docTop = await top(preview)
  assert.ok(docTop > 0, 'inactive document scrolls')
  assert.equal(await doc.getAttribute('data-active'), null)
  assert.deepEqual(await camera(), docView)

  // Dispatch synchronously so both events belong to the same gesture even on a slow machine.
  await body.evaluate(el => { el.scrollTop = 0 })
  await page.evaluate(ids => {
    for (const id of ids) document.querySelector('[data-frame-id="' + id + '"] .rf-card-head')
      .dispatchEvent(new WheelEvent('wheel', { deltaY: 80, bubbles: true, cancelable: true }))
  }, [await chat.getAttribute('data-frame-id'), await doc.getAttribute('data-frame-id')])
  assert.equal(await top(body), 160, 'both wheel events scroll the first card')
  assert.equal(await top(preview), docTop)
}

async function checkCardDeletion(chat) {
  const threadId = await chat.getAttribute('data-frame-id')
  await send(chat, 'test card deletion')
  await idle()
  const saved = await boardWhere((x) => cardOfBoard(x, threadId)?.props.messages.at(-2)?.text === 'test card deletion' &&
    cardOfBoard(x, threadId)?.props.messages.at(-1)?.text, 'card deletion reply')
  const result = JSON.parse(cardOfBoard(saved, threadId).props.messages.at(-1).text)
  assert.equal((await readFile(result.file, 'utf8')).trim(), 'Keep this file.')
  assert.match(await readFile(join(repoPath, '.codeboard', 'elements', result.widgetId, 'index.html'), 'utf8'), /Keep this widget/)
  assert.ok(!saved.cards.some((c) => c.id === result.widgetId || c.title === 'Temporary note'))
}

async function checkWorkHistory(chat) {
  // Live and settled work history. Group by MCP server, method, then individual call.
  await send(chat, 'ask question with tools')
  const working = chat.locator('.msg.agent.running')
  const server = working.locator('.trace-server')
  const question = working.getByText('Which styling system should we use?')
  await question.waitFor()
  await server.getByText('24 calls').waitFor()
  await server.getByText('1 failed').waitFor()
  assert.equal(await server.locator('.trace-method').count(), 0)
  await server.locator('.trace-line').first().click()
  assert.equal(await server.locator('.trace-method').count(), 3)
  assert.equal(await server.getByText('8 calls').count(), 3)
  await shot('grouped-tools')
  const snapshots = server.locator('.trace-method').filter({ hasText: 'snapshot' })
  await snapshots.locator('.trace-line').first().click()
  await snapshots.getByText('Step 4', { exact: true }).click()
  await snapshots.getByText('Result from tab 4').waitFor()
  await shot('tool-details')
  await working.locator('.trace-turn-header').click()
  assert.equal(await working.locator('.trace-work-list, .tasks-bar').count(), 0)
  await working.getByText('I checked the pages.').waitFor()
  await chat.getByRole('button', { name: 'Collapse work history' }).click()
  assert.equal(await chat.locator('.trace-turn-header').count(), 0)
  assert.equal(await working.locator('.msg-working:last-child').innerText(), 'Waiting for input')
  await question.waitFor()
  await working.getByText('Submit answer').click()
  await idle()
  await chat.locator('.msg.agent').last().getByText(/proceeding with/).waitFor()
  assert.equal(await chat.locator('.trace-turn-header').count(), 0)
  await chat.getByRole('button', { name: 'Show work history' }).click()
  const settled = chat.locator('.msg.agent').last()
  assert.equal(await settled.locator('.trace-work-list').count(), 0)
  await settled.locator('.trace-turn-header').click()
  await settled.getByText('24 calls').waitFor()
  await settled.locator('.trace-turn-header').click()
  assert.equal(await settled.locator('.trace-work-list, .tasks-bar').count(), 0)
}

async function dragCardToThread(fromId, toThreadId, { fromRight = true } = {}) {
  const head = await cardById(fromId).locator('.rf-card-head').boundingBox()
  const target = await cardById(toThreadId).locator('.card-main-col').boundingBox()
  assert.ok(head && target, `source card (${fromId}) and target thread (${toThreadId}) are visible on screen`)
  const grabX = await page.evaluate(
    ({ id, y, x0, x1, fromRight }) => {
      const check = (x) => {
        const el = document.elementFromPoint(x, y)
        return Boolean(el?.closest('.rf-card-head') && el.closest('.rf-card')?.getAttribute('data-frame-id') === id && !el.closest('button'))
      }
      if (fromRight) {
        for (let x = x1; x > x0; x -= 12) if (check(x)) return x
      } else {
        for (let x = x0 + 40; x < x1; x += 12) if (check(x)) return x
      }
      return null
    },
    { id: fromId, y: head.y + 14, x0: head.x, x1: head.x + head.width - 8, fromRight },
  )
  assert.ok(grabX, `card header (${fromId}) has a visible grab spot`)
  await page.mouse.move(grabX, head.y + 14)
  await page.mouse.down()
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 })
  await settle(150)
  await page.mouse.up()
  await settle(250)
}

// Drag a card by its header to a target (a locator's center, or a screen point; `edge` docks at its right edge),
// checking mid-way that `hintOn` shows the drop hint.
async function dragCardTo(fromId, target, hintOn = null, { edge = false } = {}) {
  const head = await cardById(fromId).locator('.rf-card-head').boundingBox()
  let to = target
  if (typeof target.boundingBox === 'function') {
    const r = await target.boundingBox()
    to = edge ? { x: r.x + r.width + 20, y: r.y + r.height / 2 } : { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  }
  const grabX = await page.evaluate(
    ({ id, y, x0, x1 }) => {
      for (let x = x0 + 4; x < x1; x += 3) {
        const el = document.elementFromPoint(x, y)
        if (el?.closest('.rf-card-head') && el.closest('.rf-card')?.getAttribute('data-frame-id') === id && !el.closest('button')) return x
      }
      return null
    },
    { id: fromId, y: head.y + 14, x0: head.x, x1: head.x + head.width - 8 },
  )
  assert.ok(grabX, `card header (${fromId}) has a visible grab spot`)
  await page.mouse.move(grabX, head.y + 14)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 14 })
  await settle(150)
  if (hintOn) {
    const hint = await page.evaluate(() => document.querySelector('.rf-card.drop-insert-target')?.getAttribute('data-frame-id') ?? null)
    assert.equal(hint, hintOn, 'the card under the dragged card shows it takes it')
  }
  await page.mouse.up()
  await settle(300)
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
  // New cards land exactly where the click is (and get framed), so a full view may need zooming out for free space.
  let pt
  for (let tries = 0; !pt; tries++) {
    try {
      pt = await emptyPanePoint({ x, y })
    } catch (e) {
      if (tries >= 3) throw e
      await page.evaluate(() => {
        const cam = window.__codeboardCamera
        const vp = cam.get()
        const r = document.querySelector('.react-flow').getBoundingClientRect()
        const cx = r.width / 2
        const cy = r.height / 2
        cam.set({ x: cx - (cx - vp.x) * 0.5, y: cy - (cy - vp.y) * 0.5, zoom: vp.zoom * 0.5 })
      })
      await settle(250)
    }
  }
  await pane().click({ button: 'right', position: pt })
  const menu = page.getByRole('menu', { name: 'Add card' })
  await menu.waitFor()
  await menu.getByRole('menuitem', { name: new RegExp(`^${label}`) }).click()
  await menu.waitFor({ state: 'hidden' })
}

async function rightClickNewThread(x, y, text) {
  const before = await page.locator('.rf-thread-card').evaluateAll((els) => els.map((el) => el.dataset.frameId))
  await addFromMenu(x, y, 'Thread')
  const created = await page.waitForFunction((ids) => {
    const card = document.querySelector('.rf-thread-card[data-active="true"]')
    return card && !ids.includes(card.dataset.frameId) && card.querySelector('.message-editor:focus') && card.dataset.frameId
  }, before)
  const card = cardById(await created.jsonValue())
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
  let menuDoc = await boardWhere((x) => x.cards.some((c) => kindOf(c) === 'doc'), 'doc created from add menu')
  const menuDocId = menuDoc.cards.find((c) => kindOf(c) === 'doc').id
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
  const forkInput = page.locator('.rf-thread-card.is-fork .message-editor:focus')
  await forkInput.waitFor()
  const fork = page.locator('.rf-thread-card.is-fork').first()
  const forkId = await fork.getAttribute('data-frame-id')
  const scrollCap = (el) => el.locator('.chat-scroll').evaluate((node) => getComputedStyle(node).maxHeight)
  assert.equal(await scrollCap(fork), await scrollCap(mainThread))
  await fork.locator('.rf-fork-quote').waitFor()
  await forkInput.fill('Explain the arc')
  await forkInput.press('Shift+Enter')
  await page.keyboard.insertText('Use this ')
  await fork.getByRole('button', { name: 'Add reference' }).click()
  await fork.locator('.ref-picker').getByText('How does the toss work?', { exact: true }).click()
  await forkInput.locator('.ref-pill').waitFor()
  await forkInput.press('Escape')
  await boardWhere((x) => cardOfBoard(x, forkId)?.props.draft?.refs?.[0]?.id === mainId, 'first fork draft saved')
  await cardById(mainId).locator('.fork-chip').first().click()
  await forkInput.waitFor()
  assert.match(await forkInput.textContent(), /^Explain the arc\nUse this How does the toss work/)
  await shot('fork-draft')
  await forkInput.press('Enter')
  await idle()
  await settle()

  let b = await boardWhere((x) => x.cards.some((c) => c.parentId === mainId), 'fork attached to parent sidebar')
  const forkCardData = b.cards.find((c) => c.parentId === mainId)
  assert.ok(forkCardData, 'fork exists as child card')
  assert.equal(b.cards.find((c) => c.id === mainId).sidebarOpen, true, 'parent sidebar opened on fork')
  assert.equal(await page.locator('.react-flow__edge').count(), 0, 'still zero relationship lines on the board')

  assert.equal(forkCardData.props.messages[0].refs[0].id, mainId)
  assert.equal(forkCardData.props.messages[0].refs[0].offset, 'Explain the arc\nUse this '.length)
  // Both threads reach their own request before either receives an answer.
  await send(fork, 'ask question')
  await fork.locator('.trace-request-card.question').waitFor()
  await send(mainThread, 'ask question')
  await mainThread.locator('.trace-request-card.question').waitFor({ timeout: 6000 })
  await page.evaluate(id => window.__codeboardCamera.fit([id], { padding: 65, maxZoom: 0.8, top: 70 }), mainId)
  await settle(250)
  await shot('parallel-questions')
  await mainThread.getByRole('button', { name: 'Stop working' }).click()
  await mainThread.getByText('Stopped.', { exact: true }).waitFor()
  assert.equal(await mainThread.locator('.msg-working').count(), 0)
  assert.ok(await fork.locator('.msg-working .spin').isVisible())
  await fork.locator('.msg.running .trace-request-card.question').getByText('Submit answer').click()
  await idle()
  await fork.locator('.msg.agent').last().getByText(/proceeding with/).waitFor()
  // Clicking empty board deselects, but the side panel (with its tab row) MUST stay open!
  await pane().click({ position: { x: 40, y: 40 } })
  await settle(200)
  const panelTabs = () => cardById(forkCardData.id).locator('.panel-tabs')
  assert.equal(await panelTabs().isVisible(), true, 'side panel does not auto-close on deselect')
  for (const thread of [mainThread, fork]) {
    assert.equal(await thread.getAttribute('data-active'), null)
    assert.ok(await thread.getByLabel('Message', { exact: true }).isVisible())
    assert.ok(await thread.getByRole('button', { name: 'Add reference' }).isVisible())
    assert.equal(await thread.locator('.msg-working').count(), 0)
  }
  assert.equal(await panelTabs().getByRole('tab', { name: forkCardData.title }).getAttribute('aria-selected'), 'true')

  // Stamp DOM identity on the fork card before toggling sidebar closed & back open, and before promoting.
  await page.evaluate((fid) => {
    const el = document.querySelector(`.rf-card[data-frame-id="${fid}"]`)
    window.__forkDomRef = el
  }, forkCardData.id)

  // The layers button closes the side panel → child stays mounted (hidden), zero unmount!
  const toggleBtn = cardById(mainId).getByRole('button', { name: /^Toggle side panel for/ })
  await toggleBtn.click()
  await settle(150)
  const hiddenPreserved = await page.evaluate((fid) => {
    const el = document.querySelector(`.rf-card[data-frame-id="${fid}"]`)
    return el === window.__forkDomRef && getComputedStyle(el).visibility === 'hidden'
  }, forkCardData.id)
  assert.equal(hiddenPreserved, true, 'collapsing sidebar hides child without unmounting')

  // Click it again → the panel reopens on the same tab with the exact same DOM node!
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
  assert.equal(await scrollCap(fork), await scrollCap(mainThread))
  await shot('promoted-fork')

  // 4. A fresh thread writes a Doc card through the card_create MCP tool → it becomes an attached subcard of that thread.
  await addFromMenu(700, 520, 'Thread')
  await settle(200)
  const docThread = page.locator('.rf-thread-card[data-active="true"]')
  const docThreadId = await docThread.getAttribute('data-frame-id')
  await send(docThread, 'Write a plan document for the toss')
  await idle()
  b = await boardWhere((x) => x.cards.some((c) => kindOf(c) === 'doc'), 'doc created from thread')
  const docData = b.cards.find((c) => kindOf(c) === 'doc')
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
    await cardById(docThreadId).getByRole('button', { name: /^Toggle side panel for/ }).click()
    await settle(200)
  }

  const docBefore = await readBoard().then((x) => {
    const c = cardOfBoard(x, docData.id)
    return { parentId: c.parentId, x: c.x, y: c.y }
  })
  // The floating picked-up thread can overlap the panel's left side, so grab a visible spot on the header (clear of its buttons).
  await dragCardToThread(docData.id, mainId)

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
  const srv = http.createServer((req, res) => {
    if (req.url === '/test-sign-in') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'test_session=active; Path=/; SameSite=Lax' })
      res.end('<script>window.opener.postMessage("signed-in", location.origin); window.close()</script>')
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<html><head><title>Dev Preview</title></head><body><h1>Hello Localhost</h1><div style="height:4000px"></div></body></html>')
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

    const signedIn = await cardById(brData.id).locator('webview').evaluate((wv) =>
      wv.executeJavaScript(`new Promise(resolve => {
        window.addEventListener('message', e => resolve(e.data === 'signed-in' && document.cookie.includes('test_session=active')), { once: true })
        if (!window.open('/test-sign-in')) resolve(false)
        setTimeout(() => resolve(false), 5000)
      })`, true))
    assert.equal(signedIn, true, 'the sign-in popup shares cookies and can message its opener')
    await cardById(brData.id).getByRole('button', { name: 'Open in default browser' }).click()
    // Attach a Terminal child from the browser's "attach a subcard" menu; it opens in the side panel.
    await cardById(brData.id).getByRole('button', { name: /^Attach a subcard to/ }).click()
    await cardById(brData.id).getByRole('menuitem', { name: 'Terminal' }).click()
    b = await boardWhere((x) => x.cards.some((c) => c.kind === 'terminal' && c.parentId === brData.id), 'terminal attached to browser')
    const termData = b.cards.find((c) => c.kind === 'terminal')
    // Frame the browser with its panel (xterm doesn't draw while off screen).
    await page.evaluate((id) => window.__codeboardCamera.fit([id], { padding: 60, maxZoom: 1 }), brData.id)
    await settle(250)

    // Stamp DOM identity on both Browser <webview> and Terminal card.
    await page.evaluate(
      ({ bid, tid }) => {
        window.__wvRef = document.querySelector(`.rf-card[data-frame-id="${bid}"] webview`)
        window.__termRef = document.querySelector(`.rf-card[data-frame-id="${tid}"]`)
      },
      { bid: brData.id, tid: termData.id },
    )

    // Type a real command straight into the terminal (a shell on a pty, shown with xterm.js).
    await cardById(termData.id).locator('.xterm').click()
    await page.keyboard.type('echo browser-child-$((6*7))')
    await page.keyboard.press('Enter')
    await cardById(termData.id).locator('.xterm-rows').getByText('browser-child-42').waitFor({ timeout: 10_000 })
    await shot('browser-with-terminal')

    // Toggle the browser's side panel closed & open again: verify webview AND terminal never unmounted!
    const brToggle = cardById(brData.id).getByRole('button', { name: /^Toggle side panel for/ })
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
    assert.equal(await cardById(termData.id).locator('.xterm-rows').getByText('browser-child-42').isVisible(), true)

    // A scroll starting over an unselected browser card scrolls its page (the board stays put).
    await centerInactive(cardById(brData.id))
    const wvBox = await cardById(brData.id).locator('.rf-browser-viewport').boundingBox()
    const vpBeforeWv = await page.evaluate(() => document.querySelector('.react-flow__viewport').style.transform)
    await page.mouse.move(wvBox.x + wvBox.width / 2, wvBox.y + wvBox.height / 2)
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 100)
    await settle(400)
    const pageScroll = await page.evaluate((bid) => document.querySelector(`.rf-card[data-frame-id="${bid}"] webview`).executeJavaScript('window.scrollY'), brData.id)
    assert.ok(pageScroll > 100, `the page in the browser card scrolled down (${pageScroll})`)
    assert.equal(await page.evaluate(() => document.querySelector('.react-flow__viewport').style.transform), vpBeforeWv, 'the board stayed put')
  } finally {
    srv.closeAllConnections?.()
    srv.close()
  }

  // 7b. An agent runs a dev server in a terminal card on the board (not in the background); the reply links the card.
  const devThread = await rightClickNewThread(900, 500, 'Start the dev server')
  const devThreadId = await devThread.getAttribute('data-frame-id')
  await idle()
  b = await boardWhere((x) => x.cards.some((c) => c.kind === 'terminal' && c.title === 'Dev server'), 'agent opened a terminal card')
  const devTerm = b.cards.find((c) => c.kind === 'terminal' && c.title === 'Dev server')
  assert.equal(devTerm.parentId, undefined, 'placement "board": a card of its own, not a subcard')
  b = await boardWhere((x) => (cardOfBoard(x, devThreadId).props.messages ?? []).some((m) => m.role === 'agent' && m.createdCards?.length && !m.status && m.text), 'finished reply records the card')
  const devReply = cardOfBoard(b, devThreadId).props.messages.find((m) => m.role === 'agent')
  assert.deepEqual(devReply.createdCards, [devTerm.id], 'the reply records the card it made')
  assert.match(devReply.text, /fake-dev-server-42/, 'the command ran in the terminal and its output came back to the agent')
  // The reply links the card inline and with a chip under the reply; the chip opens (selects) the card.
  await cardById(devThreadId).locator('.clink-card', { hasText: 'Dev server' }).waitFor()
  await cardById(devThreadId).locator('.created-card-chip', { hasText: 'Dev server' }).click()
  await page.waitForFunction((id) => document.querySelector(`.rf-card[data-frame-id="${id}"]`)?.getAttribute('data-active') === 'true', devTerm.id)
  // Now in view, the card shows the same run the agent did.
  await cardById(devTerm.id).locator('.xterm-rows').getByText('fake-dev-server-42 ready').waitFor({ timeout: 10_000 })
  await shot('agent-terminal-linked')

  // Copy a card reference from its menu and paste it into a thread's message box: the card is attached.
  await cardById(devTerm.id).getByRole('button', { name: /^More actions for/ }).click()
  await page.getByRole('menuitem', { name: 'Copy card reference' }).click()
  const pasted = await page.evaluate(() => navigator.clipboard.readText())
  assert.equal(pasted, `[Dev server](codeboard://card/${devTerm.id})`)
  const devThreadCard = cardById(devThreadId)
  await page.locator('.side-items').getByRole('button', { name: /Start the dev server/i }).first().click()
  await settle(350)
  await devThreadCard.locator('.rf-card-title').first().click()
  const devBox = devThreadCard.getByLabel('Message', { exact: true })
  await devBox.click()
  await devBox.fill('Check this: ')
  await devBox.press('End')
  await page.keyboard.press('Meta+V')
  await devThreadCard.locator('.composer-refs .ref-pill', { hasText: 'Dev server' }).waitFor()
  assert.ok(!(await devBox.innerText()).includes('codeboard://'), 'the reference attaches instead of pasting a URL')
  assert.match(await devBox.textContent(), /^Check this:\s*Dev server/)
  await devThreadCard.getByRole('button', { name: 'Remove reference Dev server' }).click()
  assert.equal(await devBox.locator('.ref-pill').count(), 0)
  await devBox.fill('')

  // Drag-select on empty board draws a box above the cards and selects the cards it touches.
  await pane().click({ position: await emptyPanePoint({ x: 60, y: 60 }) })
  await page.evaluate((ids) => window.__codeboardCamera.fit(ids, { padding: 120, maxZoom: 0.6 }), [devTerm.id, devThreadId])
  await settle(300)
  const termBox = await cardById(devTerm.id).boundingBox()
  const threadBox = await cardById(devThreadId).boundingBox()
  const paneBox = await pane().boundingBox()
  const startX = Math.min(termBox.x, threadBox.x) - 30
  const startY = Math.max(paneBox.y + 70, Math.min(termBox.y, threadBox.y) - 30)
  assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.classList.contains('react-flow__pane'), { x: startX, y: startY }), true, 'marquee starts on empty board')
  await page.mouse.move(startX, startY)
  await page.mouse.down()
  await page.mouse.move(Math.max(termBox.x, threadBox.x) + 40, Math.max(termBox.y, threadBox.y) + 40, { steps: 10 })
  const marqueeOnTop = await page.evaluate(() => {
    const m = document.querySelector('.board-marquee')
    if (!m) return false
    const cardZ = Math.max(...[...document.querySelectorAll('.card-stage-item')].map((el) => Number(getComputedStyle(el).zIndex) || 0))
    // Same stacking context as the cards (both sit directly in the board wrapper's), and above every one of them.
    return m.parentElement === document.querySelector('.card-stage')?.parentElement && Number(getComputedStyle(m).zIndex) > cardZ
  })
  await page.mouse.up()
  assert.equal(marqueeOnTop, true, 'the selection box is drawn over the cards')
  await page.locator('.selection-bar').getByText(/\d+ selected/).waitFor()
  const selectedNow = await page.evaluate(() => [...document.querySelectorAll('.rf-card.selected')].map((el) => el.getAttribute('data-frame-id')))
  assert.ok(selectedNow.includes(devTerm.id) && selectedNow.includes(devThreadId), `both cards the box touched are selected (${selectedNow.join(', ')})`)
  await shot('marquee-selected')
  await pane().click({ position: await emptyPanePoint({ x: 60, y: 60 }) })

  // 7b'. Wheel gestures keep the target they started on. A pan that starts on empty board keeps panning when a card
  //      slides in under the pointer; a scroll that starts in a card scrolls the card and leaves the board alone.
  const viewportNow = () =>
    page.evaluate(() => {
      const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(([\d.]+)\)/.exec(document.querySelector('.react-flow__viewport')?.style.transform ?? '')
      return m ? { x: Number(m[1]), y: Number(m[2]), zoom: Number(m[3]) } : null
    })
  const threadNow = await cardById(devThreadId).boundingBox()
  const panAt = { x: threadNow.x - 60, y: threadNow.y + Math.min(threadNow.height / 2, 200) }
  assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.classList.contains('react-flow__pane'), panAt), true, 'the pan starts on empty board')
  const vpBeforePan = await viewportNow()
  await page.mouse.move(panAt.x, panAt.y)
  const panSteps = 12
  for (let i = 0; i < panSteps; i++) await page.mouse.wheel(30, 0)
  await settle(120)
  const vpAfterPan = await viewportNow()
  assert.equal(Math.round(vpBeforePan.x - vpAfterPan.x), panSteps * 30, 'every wheel event of the gesture panned the board, including those over the card')
  assert.ok(
    await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('.rf-card')), panAt),
    'a card slid in under the pointer during the pan',
  )
  await settle(400)

  // Right-click ▸ Terminal puts the card's top-left corner exactly where the click was.
  const clickPt = await emptyPanePoint({ x: 260, y: 220 })
  const vpClick = await viewportNow()
  const termIdsBefore = new Set((await readBoard()).cards.filter((c) => c.kind === 'terminal').map((c) => c.id))
  await pane().click({ button: 'right', position: clickPt })
  await page.getByRole('menu', { name: 'Add card' }).getByRole('menuitem', { name: /^Terminal/ }).click()
  b = await boardWhere((x) => x.cards.some((c) => c.kind === 'terminal' && !termIdsBefore.has(c.id)), 'right-click terminal')
  const placedTerm = b.cards.find((c) => c.kind === 'terminal' && !termIdsBefore.has(c.id))
  assert.ok(Math.abs(placedTerm.x - (clickPt.x - vpClick.x) / vpClick.zoom) <= 1, `x at the click (${placedTerm.x})`)
  assert.ok(Math.abs(placedTerm.y - (clickPt.y - vpClick.y) / vpClick.zoom) <= 1, `y at the click (${placedTerm.y})`)

  // A scroll that starts in the terminal scrolls its scrollback, not the board.
  const placedXterm = cardById(placedTerm.id).locator('.xterm')
  await placedXterm.waitFor()
  await placedXterm.click()
  await page.keyboard.type('for i in $(seq 1 120); do echo scroll-line-$i; done; echo http://localhost:4599/')
  await page.keyboard.press('Enter')
  await cardById(placedTerm.id).locator('.xterm-rows').getByText('scroll-line-120').waitFor({ timeout: 10_000 })
  await centerInactive(cardById(placedTerm.id))
  const xtermBox = await placedXterm.boundingBox()
  const vpBeforeTermWheel = await viewportNow()
  await page.mouse.move(xtermBox.x + xtermBox.width / 2, xtermBox.y + xtermBox.height / 2)
  for (let i = 0; i < 10; i++) await page.mouse.wheel(0, -120)
  await settle(300)
  assert.deepEqual(await viewportNow(), vpBeforeTermWheel, 'the board stays put while the terminal scrolls')
  assert.equal(await cardById(placedTerm.id).locator('.xterm-rows').getByText('scroll-line-120').count(), 0, 'the terminal scrolled back')

  // A link opened from a terminal goes right beside it, level with it (or just below what's in the way).
  const browsersBefore = new Set((await readBoard()).cards.filter((c) => c.kind === 'browser').map((c) => c.id))
  await cardById(placedTerm.id).locator('.rf-card-title').first().click()
  await cardById(placedTerm.id).getByRole('button', { name: 'Open', exact: true }).click()
  b = await boardWhere((x) => x.cards.some((c) => c.kind === 'browser' && !browsersBefore.has(c.id)), 'browser from the terminal link')
  const linkBrowser = b.cards.find((c) => c.kind === 'browser' && !browsersBefore.has(c.id))
  const termNow = cardOfBoard(b, placedTerm.id)
  assert.equal(linkBrowser.x, Math.round(termNow.x + (termNow.cardW ?? 640) + 80), 'the browser opens in the column right of the terminal')
  assert.ok(linkBrowser.y >= termNow.y && linkBrowser.y - termNow.y < 2400, `the browser opens level with the terminal or just below (${linkBrowser.y} vs ${termNow.y})`)
  await shot('terminal-link-beside')

  // 7a. Nested subcards: X → N1 → N2 chain their panels (X | N1 | N2); hiding N1 hides N2 without remounting;
  //     deleting N1 moves N2 up onto X; pulling N2 out brings N3.
  await addFromMenu(300, 300, 'Doc')
  b = await boardWhere((x) => x.cards.filter((c) => kindOf(c) === 'doc' && !c.parentId && c.title === 'Untitled doc').length === 1, 'nesting root doc')
  const xId = b.cards.find((c) => kindOf(c) === 'doc' && !c.parentId && c.title === 'Untitled doc').id
  const attachNoteTo = async (id) => {
    const before = (await readBoard()).cards.filter((c) => c.parentId === id).length
    const el = cardById(id)
    // No subcards yet: the header's attach menu; otherwise the + on the open panel's tab row.
    const first = el.getByRole('button', { name: /^Attach a subcard to/ })
    if (await first.count()) {
      await first.click()
      await el.getByRole('menuitem', { name: 'Note' }).click()
    } else {
      const kid = (await readBoard()).cards.find((c) => c.parentId === id && !c.archived)
      if (cardOfBoard(await readBoard(), id).activeChildId !== kid.id) await el.getByRole('button', { name: /^Toggle side panel for/ }).click()
      await cardById(kid.id).locator('.panel-tabs').getByRole('button', { name: /^Attach to/ }).click()
      await cardById(kid.id).getByRole('menuitem', { name: 'Note' }).click()
    }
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

  // Close X's panel (its layers button) → N1 and N2 hide; both keep their DOM nodes.
  await page.evaluate((ids) => { window.__nest = ids.map((id) => document.querySelector(`.rf-card[data-frame-id="${id}"]`)) }, [n1, n2])
  const xToggle = cardById(xId).getByRole('button', { name: /^Toggle side panel for/ })
  await xToggle.click()
  await settle(200)
  const hiddenBoth = await page.evaluate((ids) => ids.every((id, i) => {
    const el = document.querySelector(`.rf-card[data-frame-id="${id}"]`)
    return el === window.__nest[i] && getComputedStyle(el).visibility === 'hidden'
  }), [n1, n2])
  assert.equal(hiddenBoth, true, 'hiding a panel hides its open descendants without unmounting')
  await xToggle.click()
  await settle(200)
  assert.equal(await page.evaluate((id) => getComputedStyle(document.querySelector(`.rf-card[data-frame-id="${id}"]`)).visibility, n2), 'visible')

  // Delete N1 from its tab → N2 moves up onto X.
  await cardById(n1).locator('.panel-tabs').getByRole('button', { name: /^Remove / }).first().click()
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

  // There is no "Make main" any more: a subcard panel offers only "put on the board".
  await settle(250)
  assert.equal(await cardById(n3).getByRole('button', { name: /^Make .* main$/ }).count(), 0, 'no make-main button')
  await shot('nested-promoted')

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
      await boardWhere((x) => x.cards.some((c) => kindOf(c) === 'image' && c.parentId === devCard.id), 'screenshot attached as image subcard')
      assert.equal(await page.evaluate((id) => document.querySelector(`.rf-card[data-frame-id="${id}"] .device-frame`) === window.__devImg, devCard.id), true, 'stream element survives subcard changes')

      // Drag the device card into a fresh thread → composer chip naming the device → agent gets agent-device for it.
      // Right-click New puts the thread exactly at the click, so click to the right of the device card.
      const devAt = cardOfBoard(await readBoard(), devCard.id)
      await page.evaluate((v) => window.__codeboardCamera.set(v), { x: 40 - devAt.x * 0.4, y: 120 - devAt.y * 0.4, zoom: 0.4 })
      await settle(250)
      const devBox = await devEl.boundingBox()
      const paneBox2 = await pane().boundingBox()
      await addFromMenu(devBox.x + devBox.width + 40 - paneBox2.x, devBox.y - paneBox2.y, 'Thread')
      await settle(250)
      const devThreadId = await page.locator('.rf-thread-card[data-active="true"]').getAttribute('data-frame-id')
      await page.evaluate((ids) => window.__codeboardCamera.fit(ids, { padding: 80, maxZoom: 0.6 }), [devCard.id, devThreadId])
      await settle(300)
      await dragCardToThread(devCard.id, devThreadId, { fromRight: false })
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
  assert.equal(notes.kind, 'file', 'an opened file is a file card')
  assert.equal(kindOf(notes), 'doc', '.md opens in the doc viewer')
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
  b = await boardWhere((x) => x.cards.some((c) => kindOf(c) === 'sheet'), 'sheet created from add menu')
  const sheetCard = b.cards.find((c) => kindOf(c) === 'sheet')
  assert.equal(sheetCard.props?.file, '.codeboard/files/Untitled sheet.xlsx')
  assert.ok(existsSync(join(repoPath, '.codeboard', 'files', 'Untitled sheet.xlsx')))
  await cardById(sheetCard.id).locator('.sheet-grid canvas').first().waitFor({ timeout: 30_000 })
  await shot('sheet-card')

  const pdfPath = join(repoPath, 'paper.pdf')
  await writeFile(pdfPath, TINY_PDF)
  await stubOpenDialog([pdfPath])
  await addFromMenu(320, 320, 'Open file')
  b = await boardWhere((x) => x.cards.some((c) => kindOf(c) === 'pdf'), 'pdf opened as a card')
  const pdfCard = b.cards.find((c) => kindOf(c) === 'pdf')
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
    assert.equal(kindOf(card), 'docx')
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
  b = await boardWhere((x) => x.cards.some((c) => kindOf(c) === 'image' && c.props?.file === 'screens/login.png'), 'image card on the reply’s own file')
  const imgCard = b.cards.find((c) => kindOf(c) === 'image' && c.props?.file === 'screens/login.png')
  assert.equal(imgCard.title, 'Login screen')
  assert.equal(imgCard.asset, undefined, 'a picture in the project is used where it is, not copied')
  const imgEl = cardById(imgCard.id)
  await imgLoaded(`.rf-card[data-frame-id="${imgCard.id}"] .image-stage img`)
  await shot('image-dragged-out')

  // The heading's section (heading, picture, text) → one Markdown doc whose relative link shows the picture.
  const cardsBefore = new Set((await readBoard()).cards.map((c) => c.id))
  await dragOutOfReply(shotThreadEl.locator('.msg.agent h2', { hasText: 'Login screen' }))
  b = await boardWhere((x) => x.cards.some((c) => !cardsBefore.has(c.id) && kindOf(c) === 'doc' && c.props?.file), 'section dropped as one doc with a file')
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
  b = await boardWhere((x) => x.cards.some((c) => kindOf(c) === 'image' && /^\.codeboard\/assets\/login marked\.png$/.test(c.props?.file ?? '')), 'flattened copy on a new card')
  const flatCard = b.cards.find((c) => kindOf(c) === 'image' && c.props?.file === '.codeboard/assets/login marked.png')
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
  await dragCardToThread(imgCard.id, shotThreadId)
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

  // 7f. Cross-card drag and drop: content goes into editors, tools dock into side panels. Reply text dropped on a doc
  //     goes into the doc; a shell block dropped on bare board opens a terminal with the command typed (not run), and
  //     dropped on a terminal is pasted at its prompt; an image card dropped on a doc moves into it (the card leaves the
  //     board, the file stays); a card dropped on a side panel's tab row goes in where it was let go; tabs reorder.
  const dndThread = await rightClickNewThread(300, 260, 'Give me the setup steps')
  const dndThreadId = await dndThread.getAttribute('data-frame-id')
  await idle()
  const dndReply = cardById(dndThreadId).locator('.msg.agent .msg-body').first()
  await dndReply.locator('pre').waitFor()
  let before = new Set((await readBoard()).cards.map((c) => c.id))
  await addFromMenu(900, 300, 'Doc')
  b = await boardWhere((x) => x.cards.some((c) => !before.has(c.id) && kindOf(c) === 'doc'), 'a doc to drop into')
  const dndDoc = b.cards.find((c) => !before.has(c.id) && kindOf(c) === 'doc')
  const dndDocPath = join(repoPath, dndDoc.props.file)
  const frame = async (ids) => {
    await page.evaluate((ids) => window.__codeboardCamera.fit(ids, { padding: 80, maxZoom: 1 }), ids)
    await settle(350)
  }
  // Press on a block (picking it first) and drag it to a screen point, checking the hint over the way.
  async function dragBlockTo(block, to, hintOn) {
    await block.click()
    await settle(150)
    const box = await block.boundingBox()
    await page.mouse.move(box.x + Math.min(40, box.width / 2), box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 14 })
    await settle(120)
    if (hintOn) {
      const hint = await page.evaluate(() => document.querySelector('.rf-card.drop-insert-target')?.getAttribute('data-frame-id') ?? null)
      assert.equal(hint, hintOn, 'the card under the pointer shows it takes the drop')
    }
    await page.mouse.up()
    await settle(400)
  }
  const centerOf = async (loc) => {
    const r = await loc.boundingBox()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  }

  // Reply text → the doc.
  await frame([dndThreadId, dndDoc.id])
  await dragBlockTo(dndReply.locator('p', { hasText: 'Install once' }), await centerOf(cardById(dndDoc.id).locator('.doc-editor-body')), dndDoc.id)
  for (let i = 0; i < 40 && !/Install once, then start the server\./.test(await readFile(dndDocPath, 'utf8')); i++) await settle(100)
  assert.match(await readFile(dndDocPath, 'utf8'), /Install once, then start the server\./, 'reply text went into the doc')
  assert.equal(await page.locator('.rf-card.drop-insert-target').count(), 0, 'the hint clears after the drop')
  await shot('dnd-text-into-doc')

  // A shell block → bare board: a terminal with the command waiting at the prompt.
  await frame([dndThreadId])
  before = new Set((await readBoard()).cards.map((c) => c.id))
  const dndPane = await pane().boundingBox()
  const freeSpot = await emptyPanePoint({ x: dndPane.width - 200, y: 220 })
  await dragBlockTo(dndReply.locator('pre').first(), { x: dndPane.x + freeSpot.x, y: dndPane.y + freeSpot.y })
  b = await boardWhere((x) => x.cards.some((c) => !before.has(c.id) && c.kind === 'terminal'), 'terminal made from a dropped command')
  const dndTerm = b.cards.find((c) => !before.has(c.id) && c.kind === 'terminal')
  const termRows = cardById(dndTerm.id).locator('.xterm-rows')
  await termRows.getByText('echo drop-ok-$((6*7))').first().waitFor({ timeout: 10_000 })
  await settle(400)
  assert.equal(await termRows.getByText('drop-ok-42').count(), 0, 'the dropped command is typed, not run')
  b = await boardWhere((x) => !cardOfBoard(x, dndTerm.id)?.props?.draft, 'the draft is used once')
  await page.keyboard.press('Enter')
  await termRows.getByText('drop-ok-42', { exact: true }).first().waitFor({ timeout: 10_000 })
  await shot('dnd-command-terminal')

  // The same block onto the terminal: pasted at its prompt.
  await frame([dndThreadId, dndTerm.id])
  await dragBlockTo(dndReply.locator('pre').first(), await centerOf(cardById(dndTerm.id).locator('.xterm')), dndTerm.id)
  await settle(300)
  await page.keyboard.press('Enter')
  await page.waitForFunction((id) => {
    const rows = document.querySelector(`.rf-card[data-frame-id="${id}"] .xterm-rows`)?.textContent ?? ''
    return (rows.match(/drop-ok-42(?!\))/g) ?? []).length >= 2
  }, dndTerm.id, { timeout: 10_000 })

  // The image card → the doc: it moves in (marks drawn in) and leaves the board; its file stays.
  // Selecting from the sidebar brings a card to the front: the doc (over the terminal), then the image card.
  await page.locator('.side-items').getByRole('button', { name: dndDoc.title, exact: true }).first().click()
  await settle(300)
  await page.locator('.side-items').getByRole('button', { name: 'Login screen', exact: true }).first().click()
  await settle(300)
  await frame([dndDoc.id, imgCard.id])
  await shot('dnd-before-image-move')
  // A spot on the doc's text that nothing covers.
  const docSpot = await page.evaluate((id) => {
    const r = document.querySelector(`.rf-card[data-frame-id="${id}"] .doc-editor-body`).getBoundingClientRect()
    for (let y = r.top + 10; y < r.bottom; y += 12)
      for (let x = r.left + 10; x < r.right; x += 12)
        if (document.elementFromPoint(x, y)?.closest('.rf-card')?.getAttribute('data-frame-id') === id) return { x, y }
    return null
  }, dndDoc.id)
  assert.ok(docSpot, 'part of the doc is in view')
  await dragCardTo(imgCard.id, docSpot, dndDoc.id)
  b = await boardWhere((x) => !cardOfBoard(x, imgCard.id), 'the image card left the board')
  for (let i = 0; i < 40 && !/!\[Login screen\]\(/.test(await readFile(dndDocPath, 'utf8')); i++) await settle(100)
  const docWithPic = await readFile(dndDocPath, 'utf8')
  assert.match(docWithPic, /!\[Login screen\]\(\.\.\/(\.\.\/screens|assets)\/[^)]+\.png\)/, `the picture is linked from the doc: ${docWithPic}`)
  assert.ok(existsSync(join(repoPath, 'screens', 'login edited.png')), 'the picture file stays')
  await cardById(dndDoc.id).locator('.doc-editor-body img').first().waitFor({ timeout: 10_000 })
  await shot('dnd-image-into-doc')

  // A board card → a side panel's tab row, at the spot; then a tab reordered within the row.
  await frame([dndThreadId, dndDoc.id])
  await dragCardTo(dndDoc.id, cardById(dndThreadId).locator('.card-main-col'), null, { edge: true })
  b = await boardWhere((x) => cardOfBoard(x, dndDoc.id)?.parentId === dndThreadId, 'doc attached to the thread')
  await frame([dndThreadId, dndTerm.id])
  const docTab = page.locator(`.panel-tabs[data-tabs-parent="${dndThreadId}"]:visible .panel-tab[data-tab-id="${dndDoc.id}"]`)
  await docTab.waitFor()
  const tabBox = await docTab.boundingBox()
  await dragCardTo(dndTerm.id, { x: tabBox.x + 6, y: tabBox.y + tabBox.height / 2 })
  b = await boardWhere((x) => cardOfBoard(x, dndTerm.id)?.parentId === dndThreadId, 'terminal went into the tab row')
  const tabTitles = (x) =>
    x.cards
      .filter((c) => c.parentId === dndThreadId && !c.archived)
      .sort((p, q) => (p.tabOrder ?? p.createdAt) - (q.tabOrder ?? q.createdAt) || p.createdAt - q.createdAt)
      .map((c) => c.id)
  assert.deepEqual(tabTitles(b), [dndTerm.id, dndDoc.id], 'dropped before the tab it was let go on')
  const termTab = page.locator(`.panel-tabs[data-tabs-parent="${dndThreadId}"]:visible .panel-tab[data-tab-id="${dndTerm.id}"]`)
  await termTab.waitFor()
  const order = await page.locator(`.panel-tabs[data-tabs-parent="${dndThreadId}"]:visible .panel-tab`).evaluateAll((els) => els.map((e) => e.dataset.tabId))
  assert.deepEqual(order, [dndTerm.id, dndDoc.id], 'the tab row shows that order')
  // Drag the doc tab before the terminal tab.
  const tBox = await termTab.boundingBox()
  const dBox = await docTab.boundingBox()
  await page.mouse.move(dBox.x + dBox.width / 2, dBox.y + dBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(tBox.x + 4, tBox.y + tBox.height / 2, { steps: 10 })
  await settle(120)
  assert.equal(await page.locator('.panel-tab.gap-before, .panel-tab.gap-after').count(), 1, 'the row shows where the tab goes')
  await page.mouse.up()
  b = await boardWhere((x) => tabTitles(x)[0] === dndDoc.id, 'tabs reordered')
  assert.deepEqual(tabTitles(b), [dndDoc.id, dndTerm.id])
  await shot('dnd-tabs-reordered')

  // 7g. Subagents. delegate_task makes a task thread linked to the parent (a tab in its side panel) that runs on its own;
  //     when it finishes, the parent gets a visible wake notice and a new turn. A native subagent's steps are grouped
  //     under its row in the trace.
  const orch = await rightClickNewThread(320, 300, 'Please delegate a review of the toss')
  const orchId = await orch.getAttribute('data-frame-id')
  b = await boardWhere((x) => x.cards.some((c) => c.kind === 'thread' && c.props?.task?.parentId === orchId), 'a task thread for the delegated review')
  const taskThread = b.cards.find((c) => c.kind === 'thread' && c.props?.task?.parentId === orchId)
  assert.equal(taskThread.parentId, orchId, 'the task thread is a tab of the thread that delegated it')
  assert.equal(taskThread.title, 'Review toss physics')
  const orchEl = cardById(orchId)
  await orchEl.locator('.msg.wake').getByText(/finished/).waitFor({ timeout: 20_000 })
  await orchEl.getByRole('button', { name: 'Review toss physics' }).first().waitFor()
  await orchEl.locator('.msg.agent', { hasText: 'The review came back clean' }).waitFor({ timeout: 20_000 })
  b = await boardWhere((x) => cardOfBoard(x, taskThread.id)?.props?.task?.reported === true, 'the task is reported once')
  const orchMsgs = cardOfBoard(b, orchId).props.messages
  assert.equal(orchMsgs.filter((m) => m.wake).length, 1, 'one wake message')
  assert.match(orchMsgs.find((m) => m.wake).text, /Task \[Review toss physics\]\(codeboard:\/\/card\/[^)]+\) finished\./)
  await idle()
  // The first reply's trace: the subagent row holds its own step.
  const firstReply = orchEl.locator('.msg.agent').first()
  await firstReply.locator('.trace-turn-header.settled').click()
  const subRow = firstReply.locator('.trace-row.subagent')
  await subRow.getByText('1 step').waitFor()
  assert.equal(await firstReply.getByText('Read config.json').count(), 0, 'the subagent\'s step is inside its row')
  await subRow.locator('.trace-line').first().click()
  await subRow.getByText('Read config.json').waitFor()
  await shot('subagents')

  // Keep a new thread with an unsent draft through deselection and restart.
  const drafting = await rightClickNewThread(200, 160)
  const draftId = await drafting.getAttribute('data-frame-id')
  await drafting.getByLabel('Message', { exact: true }).fill('Draft remains')
  await pane().click({ position: await emptyPanePoint({ x: 110, y: 120 }) })
  await boardWhere((x) => cardOfBoard(x, draftId)?.props.draft?.text === 'Draft remains', 'draft after deselection')

  // 8. Restart Electron and verify board persistence.
  await app.close()
  app = null
  // Quitting stops the device hub and removes its record.
  assert.equal(existsSync(join(data, 'devices', 'hub.json')), false, 'device hub stopped on quit')
  await launch()
  await cardById(mainId).waitFor({ timeout: 10_000 })
  // File cards come back pointing at their files, with the text read from disk.
  await cardById(notes.id).getByText('Back again.').waitFor({ timeout: 10_000 })
  assert.equal(cardOfBoard(await readBoard(), notes.id).body, '')
  assert.equal(await page.locator('.react-flow__edge').count(), 0, 'zero edges after restart')
  const chat = cardById(draftId)
  const input = chat.getByLabel('Message', { exact: true })
  await page.evaluate((id) => window.__codeboardCamera.fit([id], { padding: 100, maxZoom: 0.8 }), draftId)
  await settle()
  await input.click()
  assert.equal(await input.innerText(), 'Draft remains')
  await send(chat, 'ask question')
  await chat.getByText('Which styling system should we use?').waitFor()
  await send(chat, 'first queued')
  await send(chat, 'second queued')
  assert.equal(await chat.locator('.queued-message').count(), 2)
  await input.fill('adjust the scope')
  await chat.getByRole('button', { name: 'Steer', exact: true }).click()
  await chat.locator('.msg.user', { hasText: 'adjust the scope' }).waitFor()
  await chat.getByText('Tailwind', { exact: true }).click()
  await chat.getByText('Submit answer').click()
  await chat.locator('.msg.user', { hasText: 'second queued' }).waitFor()
  await idle()
  await chat.locator('.msg.agent', { hasText: 'proceeding with Tailwind' }).waitFor()
  await send(chat, 'ask question')
  await chat.getByText('Which styling system should we use?').waitFor()
  await send(chat, 'queue on stop')
  await chat.getByRole('button', { name: 'Stop working' }).click()
  await chat.getByText('Stopped.', { exact: true }).waitFor()
  await chat.getByText('Resume', { exact: true }).click()
  await idle()
  await send(chat, 'stream long reply')
  await chat.getByText(/Paragraph 3/).first().waitFor()
  const loader = chat.locator('.msg.agent.running > .msg-working:last-child')
  assert.ok(await loader.locator('.spin').isVisible())
  assert.equal(await loader.innerText(), 'Working…')
  assert.ok(await loader.evaluate(el => {
    const bounds = el.getBoundingClientRect()
    const pane = el.closest('.chat-scroll')
    return bounds.top >= pane.querySelector('.msg-body.streaming').getBoundingClientRect().bottom &&
      bounds.bottom <= pane.getBoundingClientRect().bottom
  }), 'loader follows streamed text into view')
  const distance = () => chat.locator('.chat-scroll').evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
  assert.ok((await distance()) < 3, 'follow text appended to an existing message')
  await chat.locator('.chat-scroll').evaluate((el) => { el.scrollTop = 0 })
  await idle()
  assert.equal(await chat.locator('.msg-working').count(), 0)
  assert.ok((await distance()) > 500, 'stay up after manual scroll')

  await checkWorkHistory(chat)
  await checkCardDeletion(chat)
  await checkCardScrolling(chat)
  await checkSelectionForks()
  await checkWidgetEmbeds()
  await checkSlashCommands()
  await checkProviderPanel()
  assert.deepEqual(errors, [], `unexpected console/page errors: ${errors.join('; ')}`)
  console.log('ALL DESKTOP CHECKS PASSED')
} catch (e) {
  if (shots && page) await page.screenshot({ path: join(shots, 'zz-failure.png') }).catch(() => {})
  throw e
} finally {
  if (app) await app.close().catch(() => {})
  await rm(data, { recursive: true, force: true }).catch(() => {})
  await rm(workspaceParent, { recursive: true, force: true }).catch(() => {})
}
