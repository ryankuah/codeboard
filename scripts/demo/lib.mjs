// Shared helpers for the README recordings (scripts/demo/record-*.mjs).
// Each recording seeds a project folder and its board, launches the real app with the scripted fake agent
// (tests/fake-agent.cjs + a CODEBOARD_FAKE_SCRIPT module), drives it like a person would, captures frames over CDP
// and encodes an MP4 and a GIF into docs/. Needs ffmpeg and a prior `npm run build`.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

export const here = dirname(fileURLToPath(import.meta.url))
export const root = resolve(here, '..', '..')
export const docsDir = join(root, 'docs')

let idSeq = 0
const nid = (p) => `${p}-${(++idSeq).toString(36).padStart(4, '0')}demo`

// ─── Board seeding (board.json v5) ───

export function threadCard({ id = nid('t'), title, x, y, w = 560, h, messages = [], parentId, ...rest }) {
  return { id, kind: 'thread', title, body: '', props: { messages }, x, y, ...(w ? { cardW: w } : {}), ...(h ? { cardH: h } : {}), ...(parentId ? { parentId } : {}), createdAt: Date.now(), updatedAt: Date.now(), ...rest }
}
export function browserCard({ id = nid('br'), title, url, mobile = false, x, y, w, h, ...rest }) {
  return {
    id,
    kind: 'browser',
    title,
    body: '',
    props: { url, viewportPreset: mobile ? 'mobile' : 'desktop' },
    x,
    y,
    ...(w ? { cardW: w } : {}),
    ...(h ? { cardH: h } : {}),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...rest,
  }
}
export function fileCard({ id, kind, title, file, x, y, w, h, ...rest }) {
  return { id: id ?? nid(kind.slice(0, 2)), kind, title, body: '', props: { file }, x, y, ...(w ? { cardW: w } : {}), ...(h ? { cardH: h } : {}), createdAt: Date.now(), updatedAt: Date.now(), ...rest }
}
/** An HTML widget card; its HTML is written to .codeboard/elements/<id>/index.html by seedProject. */
export function widgetCard({ id = nid('el'), title, html, x, y, w, h, ...rest }) {
  return {
    id,
    kind: 'html',
    title,
    body: '',
    htmlFile: `.codeboard/elements/${id}/index.html`,
    __html: html,
    x,
    y,
    ...(w ? { cardW: w } : {}),
    ...(h ? { cardH: h } : {}),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...rest,
  }
}
export const userMsg = (text, extra = {}) => ({ id: nid('m'), role: 'user', text, at: Date.now() - 60_000, ...extra })
export const agentMsg = (text, extra = {}) => ({ id: nid('m'), role: 'agent', text, at: Date.now() - 50_000, startedAt: Date.now() - 58_000, finishedAt: Date.now() - 50_000, model: 'claude-opus-5-5', ...extra })

/** Make the temp workspace: project folder (git repo) with its files and board, plus the app's data folder. */
export function seedProject({ name, id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), files = {}, cards = [] }) {
  const work = mkdtempSync(join(tmpdir(), `codeboard-rec-${id}-`))
  const data = join(work, 'data')
  const repo = join(work, id)
  const frames = join(work, 'frames')
  for (const d of [data, repo, frames]) mkdirSync(d, { recursive: true })
  execFileSync('git', ['init', '-q', repo])
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repo, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  const now = Date.now()
  const clean = cards.map((c) => {
    if (c.__html !== undefined) {
      const abs = join(repo, c.htmlFile)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, c.__html)
    }
    const { __html: _drop, ...rest } = c
    return rest
  })
  mkdirSync(join(repo, '.codeboard'), { recursive: true })
  writeFileSync(join(repo, '.codeboard', 'board.json'), JSON.stringify({ version: 5, projectId: id, updatedAt: now, cards: clean, drawings: [] }, null, 2))
  writeFileSync(join(data, 'canvas-projects.json'), JSON.stringify([{ id, name, codebasePath: repo, createdAt: now, updatedAt: now }], null, 2))
  return { work, data, repo, frames, projectId: id }
}

// ─── App ───

/**
 * Launch the app on a seeded workspace, open the project and connect the scripted agent.
 * `size` is the window's content size; recordings are captured at that size (times the screen's pixel ratio).
 */
export async function launch(ws, { script, size = { width: 1440, height: 900 }, env = {} } = {}) {
  const fullEnv = {
    ...process.env,
    CODEBOARD_DATA_DIR: ws.data,
    CODEBOARD_AGENT: 'fake',
    CODEBOARD_AGENT_RUN_MS: '400',
    ...(script ? { CODEBOARD_FAKE_SCRIPT: script } : {}),
    ...env,
  }
  delete fullEnv.ELECTRON_RUN_AS_NODE
  const app = await _electron.launch({ args: [root], env: fullEnv, cwd: root })
  const page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }, s) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.setContentSize(s.width, s.height)
    w.center()
  }, size)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  // Open the project if the board isn't showing yet.
  await page.waitForSelector('.side-items, .react-flow', { timeout: 20_000 })
  if (!(await page.locator('.react-flow__pane').count())) await page.getByText(ws.name ?? '', { exact: false }).first().click().catch(() => {})
  await page.locator('.react-flow__pane').waitFor({ timeout: 20_000 })
  // Connect the scripted agent through Settings, as a person would before recording.
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('dialog', { name: 'Settings' }).waitFor()
  await page.getByRole('button', { name: 'Add provider' }).click()
  await page.locator('.connform').getByRole('button', { name: 'Add connection' }).click()
  await page.getByRole('dialog', { name: 'Settings' }).waitFor({ state: 'hidden' })
  await page.waitForTimeout(400)
  return { app, page, errors }
}

// ─── Overlays: cursor, click ripple, caption ───

export async function addOverlays(page) {
  const icon = 'data:image/png;base64,' + readFileSync(join(root, 'build', 'icon.png')).toString('base64')
  await page.addStyleTag({
    content: `
    /* The project's folder is a temp path in recordings; don't show it. */
    .crumb-path { display: none !important; }
    #demo-cursor { position: fixed; z-index: 2147483647; left: -40px; top: -40px; width: 22px; height: 22px; pointer-events: none;
      transform: translate(-3px, -2px); transition: transform .05s; filter: drop-shadow(0 2px 3px #0009); }
    #demo-cursor.down { transform: translate(-3px, -2px) scale(.86); }
    .demo-ripple { position: fixed; z-index: 2147483646; width: 34px; height: 34px; margin: -17px 0 0 -17px; border-radius: 50%;
      border: 2px solid #f2ab74; pointer-events: none; animation: demoRipple .45s ease-out forwards; }
    @keyframes demoRipple { from { transform: scale(.3); opacity: 1 } to { transform: scale(1.4); opacity: 0 } }
    #demo-caption { position: fixed; z-index: 2147483640; left: 50%; bottom: 26px; transform: translate(-50%, 10px); opacity: 0;
      pointer-events: none; transition: opacity .28s ease, transform .28s ease; white-space: nowrap; padding: 10px 18px;
      border-radius: 12px; background: #17181bee; border: 1px solid #2c2e34; box-shadow: 0 10px 30px #0008;
      font: 600 19px/1.25 Geist Variable, -apple-system, sans-serif; letter-spacing: -.01em; color: #f4f4f6; }
    #demo-caption.on { opacity: 1; transform: translate(-50%, 0); }
    #demo-caption b { color: #f2ab74; font-weight: 700; }
    #demo-end { position: fixed; inset: 0; z-index: 2147483641; display: grid; place-items: center; pointer-events: none;
      background: radial-gradient(ellipse at center, #141517f5 0%, #141517e6 55%, #141517b3 100%); opacity: 0; transition: opacity .5s ease; }
    #demo-end.on { opacity: 1; }
    #demo-end div { text-align: center; color: #f4f4f6; font-family: Geist Variable, -apple-system, sans-serif; }
    #demo-end img { width: 96px; height: 96px; margin-bottom: 14px; filter: drop-shadow(0 12px 30px #0008); }
    #demo-end h1 { margin: 0 0 10px; font-size: 56px; letter-spacing: -.03em; }
    #demo-end p { margin: 0; font-size: 23px; color: #c9cbd3; }
    `,
  })
  await page.evaluate((iconUrl) => {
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
    end.innerHTML = `<div><img src="${iconUrl}" alt=""><h1>Codeboard</h1><p>Your whole project, on one board.</p></div>`
    document.body.appendChild(end)
    const move = (e) => {
      cur.style.left = e.clientX + 'px'
      cur.style.top = e.clientY + 'px'
    }
    window.addEventListener('mousemove', move, true)
    window.addEventListener('pointermove', move, true)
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
    // Clicks inside a <webview> never reach this page, so recordings draw their ripple by hand.
    window.__demoRipple = (x, y) => {
      const rp = document.createElement('div')
      rp.className = 'demo-ripple'
      rp.style.left = x + 'px'
      rp.style.top = y + 'px'
      document.body.appendChild(rp)
      setTimeout(() => rp.remove(), 500)
    }
  }, icon)
}

export function helpers(page) {
  const wait = (ms) => page.waitForTimeout(ms)
  const moveTo = (x, y, steps = 20) => page.mouse.move(x, y, { steps })
  const boxOf = async (locator) => {
    const b = await locator.boundingBox()
    if (!b) throw new Error('Not visible: ' + locator)
    return { ...b, cx: b.x + b.width / 2, cy: b.y + b.height / 2 }
  }
  const click = async (locator, { dx, dy, steps = 18, pause = 120 } = {}) => {
    const b = await boxOf(locator)
    const x = dx === undefined ? b.cx : b.x + dx
    const y = dy === undefined ? b.cy : b.y + dy
    await moveTo(x, y, steps)
    await wait(pause)
    await page.mouse.click(x, y)
  }
  /** Type into the focused field like a person (with a little rhythm). */
  const type = async (text, delay = 38) => {
    for (const ch of text) {
      await page.keyboard.type(ch)
      await wait(delay + (ch === ' ' ? 30 : 0))
    }
  }
  const caption = (html) =>
    page.evaluate((h) => {
      clearTimeout(window.__demoCaptionTimer)
      const c = document.getElementById('demo-caption')
      c.classList.remove('on')
      if (!h) return
      window.__demoCaptionTimer = setTimeout(() => {
        c.innerHTML = h
        c.classList.add('on')
      }, c.innerHTML ? 220 : 0)
    }, html)
  const endCard = () => page.evaluate(() => document.getElementById('demo-end').classList.add('on'))
  const cam = {
    fit: (ids, opts = {}) => page.evaluate(([i, o]) => window.__codeboardCamera.fit(i, o), [ids, opts]),
    set: (vp, duration = 0) => page.evaluate(([v, d]) => window.__codeboardCamera.set(v, d), [vp, duration]),
    get: () => page.evaluate(() => window.__codeboardCamera.get()),
  }
  /** Animate the camera smoothly to frame cards (fit computes the target; set animates to it). */
  const frame = async (ids, opts = {}, duration = 900) => {
    await cam.fit(ids, { ...opts, duration })
    await wait(duration + 60)
  }
  const card = (id) => page.locator(`.rf-card[data-frame-id="${id}"]`)
  /** Drag with the mouse from one point to another, with a smooth path. */
  const drag = async (from, to, { steps = 26, hold = 140 } = {}) => {
    await moveTo(from.x, from.y, 16)
    await wait(hold)
    await page.mouse.down()
    await moveTo(to.x, to.y, steps)
    await wait(hold)
    await page.mouse.up()
  }
  /** A visible, non-button spot on a card's header to grab it by. */
  const grabPoint = async (id) => {
    const head = await boxOf(card(id).locator('.rf-card-head').first())
    const x = await page.evaluate(({ id, y, x0, x1 }) => {
      for (let x = x0 + 60; x < x1; x += 10) {
        const el = document.elementFromPoint(x, y)
        if (el?.closest('.rf-card-head') && el.closest('.rf-card')?.getAttribute('data-frame-id') === id && !el.closest('button, input')) return x
      }
      return null
    }, { id, y: head.y + head.height / 2, x0: head.x, x1: head.x + head.width - 10 })
    if (x === null) throw new Error('No grab point on ' + id)
    return { x, y: head.y + head.height / 2 }
  }
  /**
   * Click an element inside a card's iframe (widget or browser preview). Cards are drawn with a CSS scale, which
   * Playwright ignores for positions inside iframes, so map the point through the iframe's on-screen size.
   */
  const clickInFrame = async (cardId, selector, { steps = 18, pause = 140 } = {}) => {
    const iframe = card(cardId).locator('iframe').first()
    const ib = await boxOf(iframe)
    const fr = await (await iframe.elementHandle()).contentFrame()
    const r = await fr.locator(selector).first().evaluate((el) => {
      const b = el.getBoundingClientRect()
      return { x: b.x + b.width / 2, y: b.y + b.height / 2, vw: document.documentElement.clientWidth || window.innerWidth }
    })
    const k = ib.width / r.vw
    const x = ib.x + r.x * k
    const y = ib.y + r.y * k
    await moveTo(x, y, steps)
    await wait(pause)
    await page.mouse.click(x, y)
  }
  /**
   * Fill a form field in a browser card's page and optionally submit it, like a person would: the cursor moves to the
   * field, the text appears a character at a time, then the button is pressed. Driven through the <webview> API,
   * since mouse and keyboard input sent to the app don't reach the guest page.
   */
  const fillInBrowser = async (cardId, { field, text, submit, delay = 45 }) => {
    const wv = card(cardId).locator('webview').first()
    const gb = await boxOf(wv)
    const pos = await wv.evaluate(
      (el, sels) =>
        el.executeJavaScript(`(() => { const p = (s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.x + Math.min(40, r.width / 2), y: r.y + r.height / 2 } }; return { f: p(${JSON.stringify(sels.field)}), b: ${sels.submit ? `p(${JSON.stringify(sels.submit)})` : 'null'}, vw: innerWidth } })()`),
      { field, submit },
    )
    const k = gb.width / pos.vw
    const at = (p) => ({ x: gb.x + p.x * k, y: gb.y + p.y * k })
    const f = at(pos.f)
    await moveTo(f.x, f.y, 18)
    await page.evaluate(({ x, y }) => window.__demoRipple(x, y), f)
    await wv.evaluate((el, sel) => el.executeJavaScript(`document.querySelector(${JSON.stringify(sel)}).focus()`), field)
    const run = (js) => wv.evaluate((el, code) => el.executeJavaScript(code), js)
    for (let i = 1; i <= text.length; i++) {
      await run(`document.querySelector(${JSON.stringify(field)}).value = ${JSON.stringify(text.slice(0, i))}`)
      await wait(delay)
    }
    if (submit && pos.b) {
      const b = at(pos.b)
      await moveTo(b.x, b.y, 14)
      await wait(150)
      await page.evaluate(({ x, y }) => window.__demoRipple(x, y), b)
      await wv.evaluate((el, sel) => el.executeJavaScript(`document.querySelector(${JSON.stringify(sel)}).closest('form').requestSubmit()`), submit)
    }
  }
  /** Wait for an already-started agent turn to finish. */
  const waitForIdle = (timeout = 30_000) => page.waitForFunction(() => !document.querySelector('.msg.running'), null, { timeout })
  /** Wait for an agent turn that was just submitted to start running, then finish. */
  const waitForRun = async (timeout = 30_000) => {
    await page.locator('.msg.running').first().waitFor({ timeout: 5000 }).catch(() => {})
    await waitForIdle(timeout)
  }
  /** Adding a subcard pops open its parent's floating subcard bar, which sits over the top of the card; close it. */
  const hideSubbar = async (cardId) => {
    const btn = card(cardId).locator('.sidebar-toggle-btn[aria-pressed="true"]').first()
    if (await btn.count()) await click(btn)
  }
  return { wait, moveTo, boxOf, click, type, caption, endCard, cam, frame, card, drag, grabPoint, clickInFrame, fillInBrowser, waitForIdle, waitForRun, hideSubbar }
}

// ─── Capture and encode ───

export async function startCapture(page, frames) {
  const cdp = await page.context().newCDPSession(page)
  const shots = []
  let seq = 0
  cdp.on('Page.screencastFrame', async ({ data: b64, metadata, sessionId }) => {
    const file = join(frames, `f${String(seq++).padStart(5, '0')}.jpg`)
    writeFileSync(file, Buffer.from(b64, 'base64'))
    shots.push({ file, t: metadata.timestamp })
    await cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
  })
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: 2880, maxHeight: 1800, everyNthFrame: 1 })
  // Keep frames flowing even when nothing changes, so the timeline stays continuous.
  await page.evaluate(() => {
    const tick = document.createElement('div')
    tick.id = 'demo-tick'
    tick.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;z-index:2147483647;pointer-events:none'
    document.body.appendChild(tick)
    let on = false
    window.__demoTick = setInterval(() => (tick.style.background = (on = !on) ? '#121315' : '#131416'), 33)
  })
  return {
    async stop() {
      await cdp.send('Page.stopScreencast')
      await page.evaluate(() => {
        clearInterval(window.__demoTick)
        document.getElementById('demo-tick')?.remove()
      }).catch(() => {})
      return shots
    },
  }
}

/**
 * Encode frames to docs/<name>.mp4 and docs/<name>.gif. The GIF is sized for the README (width px) and kept under
 * maxGifMB (GitHub shows GIFs inline only under 10 MB) by lowering its frame rate and colours if needed.
 */
export function encode(ws, shots, { name, gifWidth = 960, fps = 12, maxGifMB = 9.5, mp4Width = 1920, trimStart = 0, crop, outDir = docsDir } = {}) {
  const start = shots.findIndex((s) => s.t - shots[0].t >= trimStart)
  const use = start < 0 ? [] : shots.slice(start)
  if (use.length < 10) throw new Error('Too few frames captured: ' + use.length)
  const lines = ['ffconcat version 1.0']
  for (let i = 0; i < use.length; i++) {
    const dur = i < use.length - 1 ? Math.max(0.001, use[i + 1].t - use[i].t) : 0.6
    lines.push(`file '${use[i].file}'`, `duration ${dur.toFixed(4)}`)
  }
  lines.push(`file '${use[use.length - 1].file}'`)
  const list = join(ws.work, 'frames.txt')
  writeFileSync(list, lines.join('\n'))
  mkdirSync(outDir, { recursive: true })
  const mp4 = join(outDir, `${name}.mp4`)
  const gif = join(outDir, `${name}.gif`)
  const ff = (args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], { stdio: 'inherit' })
  // crop: a CSS-pixel rect of the window (e.g. the board area), scaled to the frames' device pixels.
  let cropF = ''
  if (crop) {
    const [fw] = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width', '-of', 'csv=p=0', use[0].file]).toString().trim().split(',').map(Number)
    const k = fw / crop.windowWidth
    const even = (n) => Math.floor((n * k) / 2) * 2
    cropF = `crop=${even(crop.width)}:${even(crop.height)}:${even(crop.x)}:${even(crop.y)},`
  }
  ff(['-f', 'concat', '-safe', '0', '-i', list, '-vf', `fps=30,${cropF}scale=${mp4Width}:-2:flags=lanczos`, '-c:v', 'libx264', '-preset', 'slow', '-crf', '21', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4])
  for (const [f, colors] of [[fps, 160], [Math.max(8, fps - 2), 128], [8, 96], [6, 80]]) {
    ff(['-i', mp4, '-vf', `fps=${f},scale=${gifWidth}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=${colors}:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`, gif])
    const mb = statSync(gif).size / 1e6
    if (mb <= maxGifMB) {
      console.log(`Wrote ${mp4} and ${gif} (${mb.toFixed(1)} MB, ${f} fps, ${colors} colours) from ${use.length} frames`)
      return { mp4, gif, mb }
    }
  }
  throw new Error(`${gif} is over ${maxGifMB} MB even at 6 fps`)
}

export function cleanup(ws) {
  rmSync(ws.work, { recursive: true, force: true })
}

/** Run a recording: seed, launch, overlay, capture `scene`, encode, clean up. Saves failure.png on errors. */
export async function record({ name, project, script, size, env, encodeOpts = {}, cropToBoard = false, prepare, before, scene }) {
  const ws = seedProject(project)
  ws.name = project.name
  // prepare: anything the board needs running before the app opens (e.g. a dev server its browser cards load).
  if (prepare) await prepare({ ws })
  const { app, page, errors } = await launch(ws, { script, size, env })
  const h = helpers(page)
  try {
    await addOverlays(page)
    if (before) await before({ app, page, ws, h })
    const cap = await startCapture(page, ws.frames)
    await h.wait(300)
    await scene({ app, page, ws, h })
    const shots = await cap.stop()
    // Frame the clip on the board (no sidebar or title bar), so its text stays readable at README size.
    const crop = cropToBoard
      ? await page.evaluate(() => {
          const r = document.querySelector('.react-flow').getBoundingClientRect()
          return { x: r.left, y: r.top, width: r.width, height: r.height, windowWidth: window.innerWidth }
        })
      : undefined
    await app.close()
    const out = encode(ws, shots, { name, crop, ...encodeOpts })
    if (errors.length) console.warn('Page errors during recording:', errors)
    cleanup(ws)
    return out
  } catch (err) {
    await page.screenshot({ path: join(docsDir, `failure-${name}.png`) }).catch(() => {})
    await app.close().catch(() => {})
    console.error(`Recording ${name} failed; workspace kept at ${ws.work}`)
    throw err
  }
}
