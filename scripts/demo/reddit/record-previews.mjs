// Reddit clip: open a terminal, start the dev server, click its URL to open a browser beside it, then add a second
// browser to the right and drag it down to phone size, so the three sit in one tidy row.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { record } from '../lib.mjs'
import { DEV_SERVER, OUT, PACKAGE_JSON, PORT, filesFrom } from './common.mjs'
import { cardIds, fitVisible, newCard } from './util.mjs'

/** Screen box of the first occurrence of `text` in a terminal card's xterm rows. */
const textBox = (page, id, text) =>
  page.evaluate(
    ({ id, text }) => {
      const root = document.querySelector(`.rf-card[data-frame-id="${id}"] .xterm-rows`)
      if (!root) return null
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = n.textContent.indexOf(text)
        if (i < 0) continue
        const r = document.createRange()
        r.setStart(n, i)
        r.setEnd(n, i + text.length)
        const b = r.getBoundingClientRect()
        return { x: b.left, y: b.top, w: b.width, h: b.height }
      }
      return null
    },
    { id, text },
  )

// The terminal runs your login shell; give it a neutral prompt so the clip shows no user or host name.
const zdot = mkdtempSync(join(tmpdir(), 'codeboard-demo-zsh-'))
for (const f of ['.zshenv', '.zprofile', '.zlogin']) writeFileSync(join(zdot, f), '')
writeFileSync(join(zdot, '.zshrc'), "PROMPT='kettle %# '\nunsetopt PROMPT_SP\n")

await record({
  name: 'previews',
  env: { ZDOTDIR: zdot, SHELL: '/bin/zsh' },
  size: { width: 1440, height: 900 },
  cropToBoard: true,
  encodeOpts: { gifWidth: 960, fps: 12, outDir: OUT },
  project: { name: 'Kettle', files: { ...filesFrom('kettle/site'), 'dev.mjs': DEV_SERVER, 'package.json': PACKAGE_JSON }, cards: [] },
  before: async ({ h }) => {
    await h.cam.set({ x: 0, y: 0, zoom: 1 })
    await h.wait(500)
  },
  scene: async ({ page, h }) => {
    const pane = await h.boxOf(page.locator('.react-flow__pane'))
    const addAt = async (x, y, label) => {
      await h.moveTo(x, y, 18)
      await h.wait(200)
      await page.mouse.click(x, y, { button: 'right' })
      const menu = page.getByRole('menu', { name: 'Add card' })
      await menu.waitFor()
      await h.wait(450)
      await h.click(menu.getByRole('menuitem', { name: new RegExp('^' + label) }))
    }

    // 1. A terminal: start the dev server.
    let before = await cardIds(page)
    await addAt(pane.x + 60, pane.y + 140, 'Terminal')
    const term = await newCard(page, before)
    await h.wait(1200)
    await page.waitForFunction((id) => /kettle %/.test(document.querySelector(`.rf-card[data-frame-id="${id}"] .xterm-rows`)?.textContent ?? ''), term, { timeout: 20_000 })
    await h.click(h.card(term).locator('.terminal-xterm'), { dy: 30 })
    await h.wait(300)
    await h.type('npm run dev', 60)
    await page.keyboard.press('Enter')
    const url = `http://localhost:${PORT}/`
    await page.waitForFunction(({ id, url }) => document.querySelector(`.rf-card[data-frame-id="${id}"] .xterm-rows`)?.textContent.includes(url), { id: term, url }, { timeout: 20_000 })
    await h.wait(900)

    // 2. Click the URL: it opens in a browser card beside the terminal.
    const ub = await textBox(page, term, url)
    if (!ub) throw new Error('URL not found in the terminal')
    before = await cardIds(page)
    await h.moveTo(ub.x + ub.w / 2, ub.y + ub.h / 2, 20)
    await h.wait(500)
    await page.mouse.click(ub.x + ub.w / 2, ub.y + ub.h / 2)
    const desk = await newCard(page, before)
    await h.wait(1800)

    // Pull back, leaving room on the right for a phone-width browser.
    await fitVisible(page, h, { pad: 40, maxZoom: 0.62, duration: 900 })
    const vp = await h.cam.get()
    await h.cam.set({ ...vp, x: vp.x - 190 }, 600)
    await h.wait(800)

    // 3. A second browser to the right of the first, at the same page.
    const db = await h.boxOf(h.card(desk))
    before = await cardIds(page)
    await addAt(db.x + db.width + 30 * vp.zoom, db.y, 'Browser')
    const dlg = page.getByRole('dialog', { name: /browser/i })
    await dlg.waitFor()
    await h.wait(300)
    await h.click(dlg.getByRole('textbox').first())
    await page.keyboard.press('Meta+A')
    await h.type(`localhost:${PORT}`)
    await h.wait(250)
    await h.click(dlg.getByRole('button', { name: 'Open' }))
    const phone = await newCard(page, before)
    await h.wait(1500)
    await fitVisible(page, h, { pad: 40, maxZoom: 0.62, duration: 900 })

    // 4. Select it and drag its corner in to phone width, as tall as the desktop browser.
    await h.click(h.card(phone), { dx: 300, dy: 18 })
    await h.wait(400)
    const corner = h.card(phone).locator('.card-resize-handle.dir-se')
    const cb = await h.boxOf(corner)
    const pb = await h.boxOf(h.card(phone))
    const dk = await h.boxOf(h.card(desk))
    const z = (await h.cam.get()).zoom
    await h.drag({ x: cb.cx, y: cb.cy }, { x: pb.x + 400 * z, y: dk.y + dk.height }, { steps: 44, hold: 260 })
    await h.wait(1600)
    await page.mouse.click(pane.x + pane.width - 30, pane.y + pane.height - 140)
    await fitVisible(page, h, { pad: 36, maxZoom: 1, duration: 1000 })
    await h.wait(3000)
  },
})
