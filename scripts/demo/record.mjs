// Records the promo demo: node scripts/demo/record.mjs [outDir]
// Drives the real app with scripted AI replies, captures frames over CDP, and encodes docs/demo.mp4 + docs/demo.gif
// (GIF kept under 10 MB so GitHub shows it inline). Needs ffmpeg and a prior `npm run build`.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..', '..')
const outDir = resolve(process.argv[2] || join(root, 'docs'))
const work = mkdtempSync(join(tmpdir(), 'codeboard-demo-'))
const data = join(work, 'data')
const repo = join(work, 'pass-it-on')
const frames = join(work, 'frames')
for (const d of [data, repo, frames, outDir]) mkdirSync(d, { recursive: true })
execFileSync('git', ['init', '-q', repo])

// ─── Seed: one project linked to a code folder, one board with a few cards ───
const link = (id, rel, label) =>
  `<a data-canvas-link="true" href="el:${id}" data-target-id="${id}" data-rel="${rel}">${label}</a>`
const now = Date.now()
const card = (id, title, x, y, width, body, kind = 'note') => ({ id, title, kind, x, y, width, z: 1, body, updatedAt: now })
const board = {
  version: 1,
  id: 'pass-it-on',
  projectId: 'pass-it-on',
  name: 'Pass It On',
  codebasePath: repo,
  createdAt: now,
  updatedAt: now,
  questions: {},
  viewport: { x: -232, y: -36, scale: 1.22 },
  elements: [
    card(
      'overview',
      'Pass It On',
      40,
      80,
      380,
      `<p>A neighbourhood app for giving things away. Post it, someone taps <strong>I’ll take it</strong>, you hand it over.</p><ul><li><p>${link('claim-flow', 'part of', 'Claim flow')} · ${link('owner-approval', 'part of', 'Owner approval')} · ${link('notifications', 'part of', 'Notifications')}</p></li></ul>`,
      'concept',
    ),
    card('claim-flow', 'Claim flow', 480, 80, 460, ''),
    card(
      'owner-approval',
      'Owner approval',
      1000,
      80,
      360,
      `<p>The owner decides who gets the item. Requests arrive one at a time and can be approved or declined from the lock screen.</p><p>Declining never shows the claimer a reason.</p>`,
    ),
    card(
      'notifications',
      'Notifications',
      1000,
      330,
      400,
      `<table><thead><tr><th><p>Event</p></th><th><p>Who hears</p></th><th><p>Channel</p></th></tr></thead><tbody><tr><td><p>Claim requested</p></td><td><p>Owner</p></td><td><p>Push</p></td></tr><tr><td><p>Claim approved</p></td><td><p>Claimer</p></td><td><p>Push + email</p></td></tr><tr><td><p>Item picked up</p></td><td><p>Waitlist</p></td><td><p>In-app</p></td></tr></tbody></table><p>Sent through ${link('owner-approval', 'uses', 'Owner approval')} for anything that needs a decision.</p>`,
      'chart',
    ),
  ],
}
const boardDir = join(repo, '.codeboard', 'boards', board.id)
mkdirSync(join(boardDir, 'assets'), { recursive: true })
writeFileSync(join(repo, '.codeboard', '.gitignore'), '*\n')
writeFileSync(join(boardDir, 'board.json'), JSON.stringify(board, null, 2))
for (const f of ['home-feed.svg', 'claim-sheet.svg']) copyFileSync(join(here, f), join(boardDir, 'assets', f))
writeFileSync(
  join(data, 'canvas-projects.json'),
  JSON.stringify([{ id: 'pass-it-on', name: 'Pass It On', color: 'orange', codebasePath: repo, createdAt: now, updatedAt: now }]),
)

// ─── Launch ───
const env = {
  ...process.env,
  CODEBOARD_DATA_DIR: data,
  CODEBOARD_AGENT: 'fake',
  CODEBOARD_AGENT_RUN_MS: '650',
  CODEBOARD_FAKE_SCRIPT: join(here, 'agent-script.cjs'),
}
delete env.ELECTRON_RUN_AS_NODE
const app = await _electron.launch({ args: [root], env, cwd: root })
const page = await app.firstWindow()
await app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows()[0]
  w.setSize(1440, 900)
  w.center()
})
await page.locator('article[data-element-id="claim-flow"]').waitFor({ timeout: 20_000 })

// Connect the scripted provider before recording.
await page.getByRole('button', { name: 'Add connection' }).click()
const connDialog = page.getByRole('dialog', { name: 'Connections' })
await connDialog.getByRole('button', { name: 'Add connection' }).click()
await connDialog.waitFor({ state: 'hidden' })

// ─── Overlays: visible cursor, click ripple, captions ───
await page.addStyleTag({
  content: `
  #demo-cursor { position: fixed; z-index: 2147483647; left: 0; top: 0; width: 22px; height: 22px; pointer-events: none;
    transform: translate(-3px, -2px); transition: transform .05s; filter: drop-shadow(0 2px 3px #0009); }
  #demo-cursor.down { transform: translate(-3px, -2px) scale(.86); }
  .demo-ripple { position: fixed; z-index: 2147483646; width: 34px; height: 34px; margin: -17px 0 0 -17px; border-radius: 50%;
    border: 2px solid #f2ab74; pointer-events: none; animation: demoRipple .45s ease-out forwards; }
  @keyframes demoRipple { from { transform: scale(.3); opacity: 1 } to { transform: scale(1.4); opacity: 0 } }
  #demo-caption { position: fixed; z-index: 2147483640; left: calc(50% + 122px); bottom: 34px; transform: translate(-50%, 12px);
    opacity: 0; transition: opacity .3s ease, transform .3s ease; pointer-events: none; white-space: nowrap;
    padding: 12px 22px; border-radius: 14px; background: #131417ee; border: 1px solid #f2ab7466; color: #f4f4f6;
    font: 600 21px/1.2 Geist Variable, -apple-system, sans-serif; letter-spacing: -.01em; box-shadow: 0 16px 50px #000a; }
  #demo-caption.on { opacity: 1; transform: translate(-50%, 0); }
  #demo-caption b { color: #f2ab74; font-weight: 700; }
  #demo-end { position: fixed; inset: 0; z-index: 2147483641; display: grid; place-items: center; pointer-events: none;
    background: radial-gradient(ellipse at center, #141517f2 0%, #141517d9 55%, #14151799 100%); opacity: 0; transition: opacity .6s ease; }
  #demo-end.on { opacity: 1; }
  #demo-end div { text-align: center; color: #f4f4f6; font-family: Geist Variable, -apple-system, sans-serif; }
  #demo-end h1 { margin: 0 0 10px; font-size: 64px; letter-spacing: -.03em; }
  #demo-end p { margin: 0; font-size: 24px; color: #b9bbc4; }
  #demo-end p b { color: #f2ab74; }
`,
})
await page.evaluate(() => {
  const cur = document.createElement('div')
  cur.id = 'demo-cursor'
  cur.innerHTML =
    '<svg viewBox="0 0 22 22" width="22" height="22"><path d="M3 2 L3 18 L7.5 14 L10.5 20.5 L13 19.4 L10.1 13 L16 13 Z" fill="#fff" stroke="#111" stroke-width="1.3" stroke-linejoin="round"/></svg>'
  document.body.appendChild(cur)
  const cap = document.createElement('div')
  cap.id = 'demo-caption'
  document.body.appendChild(cap)
  const end = document.createElement('div')
  end.id = 'demo-end'
  end.innerHTML = '<div><h1>Codeboard</h1><p>Plan the <b>idea</b>. Let the agent write the code.</p></div>'
  document.body.appendChild(end)
  window.addEventListener('mousemove', (e) => (cur.style.left = e.clientX + 'px') && (cur.style.top = e.clientY + 'px'), true)
  window.addEventListener(
    'mousedown',
    (e) => {
      cur.classList.add('down')
      const r = document.createElement('div')
      r.className = 'demo-ripple'
      r.style.left = e.clientX + 'px'
      r.style.top = e.clientY + 'px'
      document.body.appendChild(r)
      setTimeout(() => r.remove(), 500)
    },
    true,
  )
  window.addEventListener('mouseup', () => cur.classList.remove('down'), true)
})

const wait = (ms) => page.waitForTimeout(ms)
process.on('uncaughtException', async (e) => {
  console.error(e)
  await page.screenshot({ path: join(outDir, 'failure.png') }).catch(() => {})
  await app.close().catch(() => {})
  process.exit(1)
})
process.on('unhandledRejection', (e) => process.emit('uncaughtException', e))
let mouse = { x: 900, y: 500 }
const moveTo = async (x, y, steps = 18) => {
  await page.mouse.move(x, y, { steps })
  mouse = { x, y }
}
const caption = async (html) => {
  await page.evaluate((h) => {
    const c = document.getElementById('demo-caption')
    if (!h) return c.classList.remove('on')
    c.classList.remove('on')
    setTimeout(() => {
      c.innerHTML = h
      c.classList.add('on')
    }, h && c.innerHTML ? 180 : 0)
  }, html)
}
const boxOf = async (locator) => {
  const b = await locator.boundingBox()
  return { ...b, cx: b.x + b.width / 2, cy: b.y + b.height / 2 }
}
/** Smooth pan (dy/dx) or zoom (zoom: negative = out) with many small wheel events at the pointer. */
const glide = async ({ dx = 0, dy = 0, zoom = 0, ms = 700 }) => {
  const steps = Math.max(8, Math.round(ms / 16))
  if (zoom) await page.keyboard.down('Control')
  for (let i = 0; i < steps; i++) {
    const t0 = i / steps
    const t1 = (i + 1) / steps
    const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2)
    const k = ease(t1) - ease(t0)
    await page.mouse.wheel(dx * k, zoom ? (-zoom * k) / 0.008 : dy * k)
    await wait(14)
  }
  if (zoom) await page.keyboard.up('Control')
}
/** Drag-select a phrase inside a locator, like a person would. */
const selectPhrase = async (locator, phrase) => {
  const r = await locator.evaluate((el, text) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.data.indexOf(text)
      if (i < 0) continue
      const range = document.createRange()
      range.setStart(n, i)
      range.setEnd(n, i + text.length)
      const rects = [...range.getClientRects()]
      const a = rects[0]
      const b = rects[rects.length - 1]
      return { x1: a.left + 1, y1: a.top + a.height / 2, x2: b.right - 1, y2: b.top + b.height / 2 }
    }
    return null
  }, phrase)
  if (!r) throw new Error('Phrase not found: ' + phrase)
  await moveTo(r.x1, r.y1, 14)
  await page.mouse.down()
  await moveTo(r.x2, r.y2, 16)
  await page.mouse.up()
  return r
}

const claim = page.locator('article[data-element-id="claim-flow"]')
const notes = page.locator('article[data-element-id="notifications"]')
const overview = page.locator('article[data-element-id="overview"]')

// Select the empty card and focus its AI bar before the camera rolls.
await claim.locator('.ccard-head').click()
const claimInput = claim.getByRole('textbox', { name: 'AI prompt bar for Claim flow' })
await claimInput.waitFor()
const inBox = await boxOf(claimInput)
await page.mouse.move(inBox.x + 60, inBox.cy)
mouse = { x: inBox.x + 60, y: inBox.cy }
await claimInput.click()
await page.evaluate(([x, y]) => {
  const c = document.getElementById('demo-cursor')
  c.style.left = x + 'px'
  c.style.top = y + 'px'
}, [mouse.x, mouse.y])
await wait(300)

// ─── Start capture ───
const cdp = await page.context().newCDPSession(page)
const shots = []
let seq = 0
cdp.on('Page.screencastFrame', async ({ data: b64, metadata, sessionId }) => {
  const file = join(frames, `f${String(seq++).padStart(5, '0')}.jpg`)
  writeFileSync(file, Buffer.from(b64, 'base64'))
  shots.push({ file, t: metadata.timestamp })
  await cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
})
await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: 1920, maxHeight: 1200, everyNthFrame: 1 })
// Keep frames flowing even when nothing changes, so the timeline stays continuous.
await page.evaluate(() => {
  const tick = document.createElement('div')
  tick.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;z-index:2147483647;pointer-events:none'
  document.body.appendChild(tick)
  let on = false
  setInterval(() => (tick.style.background = (on = !on) ? '#141517' : '#151618'), 33)
})
await wait(250)

// 1 ─ Prompt a card like any coding agent, and watch it write.
await caption('Prompt any card, like your <b>coding agent</b>')
await claimInput.pressSequentially('Plan what happens when someone taps “I’ll take it”', { delay: 26 })
await wait(220)
await page.keyboard.press('Enter')
await claim.locator('.rich-body h3').waitFor({ timeout: 15_000 })
await wait(500)
await glide({ dy: 520, ms: 1500 }) // follow the writing down, like a terminal
await wait(600)

// 2 ─ Scroll back up, highlight a phrase, ask about just that part.
await caption('Highlight any part, <b>ask about just that</b>')
await glide({ dy: -520, ms: 800 })
await wait(250)
const firstPara = claim.locator('.rich-body > p').first()
const sel = await selectPhrase(firstPara, 'holds the item for 24 hours')
await wait(250)
await page.mouse.click((sel.x1 + sel.x2) / 2, sel.y1, { button: 'right' })
await wait(250)
const askItem = page.getByRole('menuitem', { name: /^Ask AI/ })
const askBox = await boxOf(askItem)
await moveTo(askBox.x + 40, askBox.cy, 10)
await page.mouse.click(askBox.x + 40, askBox.cy)
const askInput = page.getByRole('textbox', { name: 'AI prompt', exact: true })
await askInput.waitFor()
await askInput.pressSequentially('What happens if the owner never replies?', { delay: 24 })
await wait(150)
await page.keyboard.press('Enter')
const peek1 = page.locator('.peek-window').last()
await page.getByText('The hold simply runs out.').waitFor({ timeout: 10_000 })
await wait(1300)

// 3 ─ Select another card: everything it touches lights up by relationship. Ask a second question there.
await caption('Every connection, <b>color-coded by relationship</b>')
await peek1.getByRole('button', { name: /^Close (Q&A|preview)$/ }).click().catch(() => {})
await moveTo(900, 640, 14)
await glide({ dx: 560, ms: 900 })
await wait(150)
const notesHead = await boxOf(notes.locator('.ccard-title, .ccard-head h3, .ccard-head').first())
await moveTo(notesHead.x + 60, notesHead.cy, 20)
await page.mouse.click(notesHead.x + 60, notesHead.cy)
await wait(1100)
await caption('Ask anywhere, <b>answers stay where you asked</b>')
const waitCell = notes.locator('td', { hasText: 'Waitlist' })
const cellSel = await selectPhrase(waitCell, 'Waitlist')
await wait(200)
await page.mouse.click((cellSel.x1 + cellSel.x2) / 2, cellSel.y1, { button: 'right' })
await wait(220)
const askItem2 = page.getByRole('menuitem', { name: /^Ask AI/ })
const askBox2 = await boxOf(askItem2)
await moveTo(askBox2.x + 40, askBox2.cy, 10)
await page.mouse.click(askBox2.x + 40, askBox2.cy)
const askInput2 = page.getByRole('textbox', { name: 'AI prompt', exact: true })
await askInput2.waitFor()
await askInput2.pressSequentially('Why tell the waitlist at all?', { delay: 24 })
await wait(120)
await page.keyboard.press('Enter')
await page.getByText('So they stop waiting.').waitFor({ timeout: 10_000 })
await wait(1200)

// 4 ─ Ask for screens and charts, and zoom out as the plan grows.
await caption('Screens, charts, timelines. <b>Watch the plan grow.</b>')
for (const btn of await page.getByRole('button', { name: /^Close (Q&A|preview)$/ }).all()) await btn.click().catch(() => {})
await glide({ zoom: -0.55, ms: 700 })
const ovHead = await boxOf(overview.locator('.ccard-head'))
await moveTo(ovHead.x + 80, ovHead.cy, 18)
await page.mouse.click(ovHead.x + 80, ovHead.cy)
const ovInput = overview.getByRole('textbox', { name: 'AI prompt bar for Pass It On' })
await ovInput.waitFor()
const ovBox = await boxOf(ovInput)
await moveTo(ovBox.x + 40, ovBox.cy, 10)
await ovInput.click()
await ovInput.pressSequentially('Sketch the key screens and chart expected claims per week', { delay: 20 })
await page.keyboard.press('Enter')
await page.locator('article[data-element-id="home-feed"]').waitFor({ timeout: 15_000 })
await moveTo(760, 470, 12)
await glide({ zoom: -0.5, ms: 1600 })
await wait(400)
await page.getByRole('button', { name: 'Fit all elements' }).click()
await moveTo(1380, 860, 20)
await wait(1700)
await caption('')
await page.evaluate(() => document.getElementById('demo-end').classList.add('on'))
await wait(2400)

await cdp.send('Page.stopScreencast')
await app.close()

// ─── Encode ───
if (shots.length < 10) throw new Error('Too few frames captured: ' + shots.length)
const lines = ['ffconcat version 1.0']
for (let i = 0; i < shots.length; i++) {
  const dur = i < shots.length - 1 ? Math.max(0.001, shots[i + 1].t - shots[i].t) : 0.5
  lines.push(`file '${shots[i].file}'`, `duration ${dur.toFixed(4)}`)
}
lines.push(`file '${shots[shots.length - 1].file}'`)
const list = join(work, 'frames.txt')
writeFileSync(list, lines.join('\n'))
const mp4 = join(outDir, 'demo.mp4')
const gif = join(outDir, 'demo.gif')
const ff = (args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], { stdio: 'inherit' })
ff(['-f', 'concat', '-safe', '0', '-i', list, '-vf', 'fps=30,scale=1920:-2:flags=lanczos', '-c:v', 'libx264', '-preset', 'slow', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4])
ff(['-i', mp4, '-vf', 'fps=8,scale=760:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle', gif])
rmSync(work, { recursive: true, force: true })
console.log(`Wrote ${mp4} and ${gif} from ${shots.length} frames`)
