// Records the promo demo: node scripts/demo/record.mjs [outDir]
// Drives the real app with scripted AI replies, captures frames over CDP, and encodes docs/demo.mp4 + docs/demo.gif
// (GIF kept under 10 MB so GitHub shows it inline). Needs ffmpeg and a prior `npm run build`.
//
// Story: it opens framed like a single chat thread with your agent. Then a question is asked about one line,
// a follow-up branches sideways into its own linked card, the links light up, and the camera pulls back to
// show a whole board instead of a scrollback.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

// ─── Seed: the "thread" card on its own, with the rest of the plan parked off-screen to the left ───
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
  viewport: { x: 0, y: 0, scale: 1 },
  elements: [
    card('claim-flow', 'Claim flow', 0, 0, 520, ''),
    card(
      'overview',
      'Pass It On',
      -700,
      -250,
      400,
      `<p>A neighbourhood app for giving things away. Post it, someone taps <strong>I’ll take it</strong>, you hand it over.</p><p>${link('claim-flow', 'part of', 'Claim flow')} · ${link('owner-approval', 'part of', 'Owner approval')} · ${link('notifications', 'part of', 'Notifications')}</p>`,
      'concept',
    ),
    card(
      'owner-approval',
      'Owner approval',
      -700,
      0,
      400,
      `<p>The owner decides who gets the item. Requests arrive one at a time and can be approved or declined from the lock screen.</p><p>Declining never shows the claimer a reason.</p>`,
    ),
    card(
      'notifications',
      'Notifications',
      -700,
      250,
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

// ─── Launch at a 16:9 content size ───
const env = {
  ...process.env,
  CODEBOARD_DATA_DIR: data,
  CODEBOARD_AGENT: 'fake',
  CODEBOARD_AGENT_RUN_MS: '600',
  CODEBOARD_FAKE_SCRIPT: join(here, 'agent-script.cjs'),
}
delete env.ELECTRON_RUN_AS_NODE
const app = await _electron.launch({ args: [root], env, cwd: root })
const page = await app.firstWindow()
await app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows()[0]
  w.setContentSize(1440, 810)
  w.center()
})
await page.locator('article[data-element-id="claim-flow"]').waitFor({ timeout: 20_000 })
await page.waitForTimeout(400)

// Connect the scripted provider before recording.
await page.getByRole('button', { name: 'Add connection' }).click()
const connDialog = page.getByRole('dialog', { name: 'Connections' })
await connDialog.getByRole('button', { name: 'Add connection' }).click()
await connDialog.waitFor({ state: 'hidden' })

// ─── Overlays: cursor, click ripple, caption band, end card ───
const BAND = 104 // px at the bottom of the canvas reserved for captions; shots are framed above it
const icon = 'data:image/png;base64,' + readFileSync(join(root, 'build', 'icon.png')).toString('base64')
await page.addStyleTag({
  content: `
  #demo-cursor { position: fixed; z-index: 2147483647; left: 0; top: 0; width: 22px; height: 22px; pointer-events: none;
    transform: translate(-3px, -2px); transition: transform .05s; filter: drop-shadow(0 2px 3px #0009); }
  #demo-cursor.down { transform: translate(-3px, -2px) scale(.86); }
  .demo-ripple { position: fixed; z-index: 2147483646; width: 34px; height: 34px; margin: -17px 0 0 -17px; border-radius: 50%;
    border: 2px solid #f2ab74; pointer-events: none; animation: demoRipple .45s ease-out forwards; }
  @keyframes demoRipple { from { transform: scale(.3); opacity: 1 } to { transform: scale(1.4); opacity: 0 } }
  #demo-band { position: fixed; z-index: 2147483639; pointer-events: none; height: ${BAND + 40}px;
    background: linear-gradient(to top, #121315 0%, #121315e6 ${Math.round((BAND / (BAND + 40)) * 55)}%, #12131500 100%); }
  #demo-caption { position: fixed; z-index: 2147483640; transform: translate(-50%, 10px); opacity: 0; pointer-events: none;
    transition: opacity .28s ease, transform .28s ease; white-space: nowrap; text-align: center;
    font: 600 23px/1.25 Geist Variable, -apple-system, sans-serif; letter-spacing: -.015em; color: #f4f4f6; }
  #demo-caption.on { opacity: 1; transform: translate(-50%, 0); }
  #demo-caption b { color: #f2ab74; font-weight: 700; }
  #demo-caption small { display: block; margin-bottom: 4px; font: 600 11px/1 IBM Plex Mono, ui-monospace, monospace;
    letter-spacing: .14em; text-transform: uppercase; color: #8b8e99; }
  #demo-end { position: fixed; inset: 0; z-index: 2147483641; display: grid; place-items: center; pointer-events: none;
    background: radial-gradient(ellipse at center, #141517f5 0%, #141517e6 55%, #141517b3 100%); opacity: 0; transition: opacity .5s ease; }
  #demo-end.on { opacity: 1; }
  #demo-end div { text-align: center; color: #f4f4f6; font-family: Geist Variable, -apple-system, sans-serif; }
  #demo-end img { width: 96px; height: 96px; margin-bottom: 14px; filter: drop-shadow(0 12px 30px #0008); }
  #demo-end h1 { margin: 0 0 10px; font-size: 60px; letter-spacing: -.03em; }
  #demo-end p { margin: 0; font-size: 25px; color: #c9cbd3; }
  #demo-end p b { color: #f2ab74; }
  #demo-end p.sub { margin-top: 18px; font-size: 16px; color: #8b8e99; }
`,
})
await page.evaluate(
  ([band, iconUrl]) => {
    const pane = document.querySelector('.canvas-world').parentElement
    const r = pane.getBoundingClientRect()
    const cur = document.createElement('div')
    cur.id = 'demo-cursor'
    cur.innerHTML =
      '<svg viewBox="0 0 22 22" width="22" height="22"><path d="M3 2 L3 18 L7.5 14 L10.5 20.5 L13 19.4 L10.1 13 L16 13 Z" fill="#fff" stroke="#111" stroke-width="1.3" stroke-linejoin="round"/></svg>'
    document.body.appendChild(cur)
    const bandEl = document.createElement('div')
    bandEl.id = 'demo-band'
    Object.assign(bandEl.style, { left: r.left + 'px', width: r.width + 'px', top: r.bottom - band - 40 + 'px' })
    document.body.appendChild(bandEl)
    const cap = document.createElement('div')
    cap.id = 'demo-caption'
    Object.assign(cap.style, { left: r.left + r.width / 2 + 'px', bottom: window.innerHeight - r.bottom + 26 + 'px' })
    document.body.appendChild(cap)
    const end = document.createElement('div')
    end.id = 'demo-end'
    end.innerHTML = `<div><img src="${iconUrl}" alt=""><h1>Codeboard</h1><p>Plan <b>sideways</b>, not down.</p><p class="sub">Runs on your local Claude Code or Codex CLI</p></div>`
    document.body.appendChild(end)
    window.addEventListener('mousemove', (e) => {
      cur.style.left = e.clientX + 'px'
      cur.style.top = e.clientY + 'px'
    }, true)
    window.addEventListener(
      'mousedown',
      (e) => {
        cur.classList.add('down')
        const rp = document.createElement('div')
        rp.className = 'demo-ripple'
        rp.style.left = e.clientX + 'px'
        rp.style.top = e.clientY + 'px'
        document.body.appendChild(rp)
        setTimeout(() => rp.remove(), 500)
      },
      true,
    )
    window.addEventListener('mouseup', () => cur.classList.remove('down'), true)

    // ─── Camera: drives the real canvas with wheel events (the same input as a trackpad), one per frame ───
    const readVp = () => {
      const m = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/.exec(
        document.querySelector('.canvas-world').style.transform,
      )
      return { x: +m[1], y: +m[2], s: +m[3] }
    }
    const fire = (dx, dy, ctrl) =>
      pane.dispatchEvent(
        new WheelEvent('wheel', { deltaX: dx, deltaY: dy, ctrlKey: ctrl, clientX: r.left, clientY: r.top, bubbles: true, cancelable: true }),
      )
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
    /** Animate to a viewport {x, y, s} (pane-relative translate + scale). */
    const camTo = (to, ms = 800) =>
      new Promise((done) => {
        const from = readVp()
        let cur = { ...from }
        const W = r.width / 2
        const H = (r.height - band) / 2
        const c0 = { x: (W - from.x) / from.s, y: (H - from.y) / from.s }
        const c1 = { x: (W - to.x) / to.s, y: (H - to.y) / to.s }
        const t0 = performance.now()
        const step = (now) => {
          const t = ms > 0 ? Math.min(1, (now - t0) / ms) : 1
          const e = ease(t)
          const s = from.s * Math.pow(to.s / from.s, e)
          const cx = c0.x + (c1.x - c0.x) * e
          const cy = c0.y + (c1.y - c0.y) * e
          const want = { x: W - cx * s, y: H - cy * s, s }
          if (Math.abs(Math.log(s / cur.s)) > 1e-6) {
            fire(0, -Math.log(s / cur.s) / 0.008, true) // zoom about the pane's top-left corner
            cur = { x: (cur.x * s) / cur.s, y: (cur.y * s) / cur.s, s }
          }
          const dx = cur.x - want.x
          const dy = cur.y - want.y
          if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) fire(dx, dy, false)
          cur = want
          if (t < 1) requestAnimationFrame(step)
          else done()
        }
        requestAnimationFrame(step)
      })
    /** World-space box around some cards (all non-archived cards when ids is empty). */
    const worldBox = (ids) => {
      const vp = readVp()
      const sel = ids?.length
        ? ids.map((id) => `article[data-element-id="${id}"]`).join(',')
        : 'article[data-element-id]'
      let b = null
      for (const el of document.querySelectorAll(sel)) {
        const q = el.getBoundingClientRect()
        const box = {
          x1: (q.left - r.left - vp.x) / vp.s,
          y1: (q.top - r.top - vp.y) / vp.s,
          x2: (q.right - r.left - vp.x) / vp.s,
          y2: (q.bottom - r.top - vp.y) / vp.s,
        }
        b = b ? { x1: Math.min(b.x1, box.x1), y1: Math.min(b.y1, box.y1), x2: Math.max(b.x2, box.x2), y2: Math.max(b.y2, box.y2) } : box
      }
      return b
    }
    /**
     * Frame cards above the caption band. opts: maxScale, scale (fixed), pad, top / bottom (pin the box's top this
     * far below the pane top, or its bottom this far above the band, instead of centring vertically).
     */
    const frameView = (ids, opts = {}) => {
      const b = worldBox(ids)
      const pad = opts.pad ?? 48
      const usableH = r.height - band
      const fit = Math.min((r.width - pad * 2) / (b.x2 - b.x1), (usableH - pad * 2) / (b.y2 - b.y1))
      const s = opts.scale ?? Math.min(opts.maxScale ?? 1.15, fit)
      const x = r.width / 2 - ((b.x1 + b.x2) / 2) * s
      const y =
        opts.top !== undefined
          ? opts.top - b.y1 * s
          : opts.bottom !== undefined
            ? usableH - opts.bottom - b.y2 * s
            : usableH / 2 - ((b.y1 + b.y2) / 2) * s
      return { x, y, s }
    }
    /** Keep a card's bottom edge above the caption band while it grows, like a chat auto-scrolling. */
    const follow = (id, ms, margin = 28) =>
      new Promise((done) => {
        const el = document.querySelector(`article[data-element-id="${id}"]`)
        const t0 = performance.now()
        const step = (now) => {
          const over = el.getBoundingClientRect().bottom - (r.bottom - band - margin)
          if (over > 0.5) fire(0, Math.max(0.5, over * 0.16), false)
          if (now - t0 < ms) requestAnimationFrame(step)
          else done()
        }
        requestAnimationFrame(step)
      })
    window.__demo = { readVp, camTo, frameView, follow, worldBox }
  },
  [BAND, icon],
)

const wait = (ms) => page.waitForTimeout(ms)
process.on('uncaughtException', async (e) => {
  console.error(e)
  await page.screenshot({ path: join(outDir, 'failure.png') }).catch(() => {})
  await app.close().catch(() => {})
  process.exit(1)
})
process.on('unhandledRejection', (e) => process.emit('uncaughtException', e))

const moveTo = (x, y, steps = 18) => page.mouse.move(x, y, { steps })
const caption = (step, html) =>
  page.evaluate(
    ([s, h]) => {
      const c = document.getElementById('demo-caption')
      c.classList.remove('on')
      if (!h) return
      setTimeout(() => {
        c.innerHTML = `<small>${s}</small>${h}`
        c.classList.add('on')
      }, c.innerHTML ? 200 : 0)
    },
    [step, html],
  )
/** Move the camera to frame some cards. */
const frame = (ids, opts = {}, ms = 800) =>
  page.evaluate(([i, o, d]) => window.__demo.camTo(window.__demo.frameView(i, o), d), [ids, opts, ms])
const follow = (id, ms) => page.evaluate(([i, d]) => window.__demo.follow(i, d), [id, ms])
const boxOf = async (locator) => {
  const b = await locator.boundingBox()
  return { ...b, cx: b.x + b.width / 2, cy: b.y + b.height / 2 }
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
  await moveTo(r.x1, r.y1, 12)
  await page.mouse.down()
  await moveTo(r.x2, r.y2, 14)
  await page.mouse.up()
  return r
}
/** Right-click the selection and pick a context-menu item. */
const contextPick = async (sel, name) => {
  await page.mouse.click((sel.x1 + sel.x2) / 2, sel.y1, { button: 'right' })
  await wait(200)
  const item = page.getByRole('menuitem', { name })
  const box = await boxOf(item)
  await moveTo(box.x + 40, box.cy, 10)
  await wait(80)
  await page.mouse.click(box.x + 40, box.cy)
}
const closeWindows = async () => {
  for (const btn of await page.getByRole('button', { name: /^Close (Q&A|preview)$/ }).all()) await btn.click().catch(() => {})
}

const claim = page.locator('article[data-element-id="claim-flow"]')

// Frame the lone card like a chat thread, select it and put the cursor in its prompt box.
await frame(['claim-flow'], { scale: 1.2, top: 40 }, 0)
await wait(200)
await claim.locator('.ccard-head').click()
const claimInput = claim.getByRole('textbox', { name: 'AI prompt bar for Claim flow' })
await claimInput.waitFor()
const inBox = await boxOf(claimInput)
await page.mouse.move(inBox.x + 70, inBox.cy)
await claimInput.click()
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
await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 })
// Keep frames flowing even when nothing changes, so the timeline stays continuous.
await page.evaluate(() => {
  const tick = document.createElement('div')
  tick.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;z-index:2147483647;pointer-events:none'
  document.body.appendChild(tick)
  let on = false
  setInterval(() => (tick.style.background = (on = !on) ? '#121315' : '#131416'), 33)
})
await wait(200)

// 1 ─ It looks like a chat: prompt, and the answer writes itself downward.
await caption('One card', 'It starts like a chat with your <b>coding agent</b>')
await claimInput.pressSequentially('Plan what happens when someone taps “I’ll take it”', { delay: 24 })
await wait(200)
await page.keyboard.press('Enter')
await claim.locator('.rich-body h3').waitFor({ timeout: 15_000 })
await follow('claim-flow', 3300)
await wait(500)

// 2 ─ A quick question about one line, answered right beside it instead of further down the thread.
await caption('Clarifying questions', 'Ask about <b>one line</b>, right where it is')
await frame(['claim-flow'], { scale: 1.2, top: 24 }, 700)
const steps = claim.locator('.rich-body ol li').nth(2)
const sel1 = await selectPhrase(steps, 'the next person in line')
await wait(150)
await contextPick(sel1, /^Ask AI/)
const askInput = page.getByRole('textbox', { name: 'AI prompt', exact: true })
await askInput.waitFor()
await askInput.pressSequentially('How is the next person picked?', { delay: 22 })
await wait(120)
await page.keyboard.press('Enter')
await page.getByText('First come, first served.').waitFor({ timeout: 10_000 })
await wait(1500)

// 3 ─ Going deeper branches sideways into its own linked card.
await caption('Follow-ups', 'Going deeper <b>branches sideways</b> into a linked card')
await closeWindows()
await wait(150)
const intro = claim.locator('.rich-body > p').first()
const sel2 = await selectPhrase(intro, '24-hour hold')
await wait(150)
await contextPick(sel2, /^Develop into new card/)
const hold = page.locator('article[data-element-id="24-hour-hold"]')
await hold.waitFor({ timeout: 10_000 })
await wait(90) // let the app start its jump to the new card, then take over so the thread stays in view
await frame(['claim-flow', '24-hour-hold'], { maxScale: 1, top: 52 }, 900)
await hold.locator('.rich-body table').waitFor({ timeout: 10_000 })
await wait(2200)

// 4 ─ Select the thread: everything it branched into lights up, color-coded by relationship.
await caption('Linked, not buried', 'Every branch stays linked, <b>color-coded by relationship</b>')
const head = await boxOf(claim.locator('.ccard-head'))
await moveTo(head.x + 90, head.cy, 16)
await page.mouse.click(head.x + 90, head.cy)
await wait(250)
await frame([], { maxScale: 0.9 }, 1000)
await wait(1800)

// 5 ─ Keep prompting: screens and charts land on the board, and the camera pulls back to the whole plan.
await caption('The whole plan', 'Screens, charts and timelines, <b>all on one board</b>')
await frame(['claim-flow', '24-hour-hold'], { scale: 0.9, bottom: 24 }, 700)
const input = claim.getByRole('textbox', { name: 'AI prompt bar for Claim flow' })
const ib = await boxOf(input)
await moveTo(ib.x + 50, ib.cy, 14)
await input.click()
await input.pressSequentially('Sketch the key screens and chart claims per week', { delay: 18 })
await page.keyboard.press('Enter')
await page.locator('article[data-element-id="home-feed"]').waitFor({ timeout: 15_000 })
await wait(300)
await frame([], { maxScale: 0.9, pad: 36 }, 1500)
await moveTo(1380, 760, 20)
await wait(2000)
await caption('', '')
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
ff(['-f', 'concat', '-safe', '0', '-i', list, '-vf', 'fps=30,scale=1920:1080:force_original_aspect_ratio=decrease:flags=lanczos,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=0x121315', '-c:v', 'libx264', '-preset', 'slow', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4])
ff(['-i', mp4, '-vf', 'fps=8,scale=760:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle', gif])
rmSync(work, { recursive: true, force: true })
console.log(`Wrote ${mp4} and ${gif} from ${shots.length} frames`)
