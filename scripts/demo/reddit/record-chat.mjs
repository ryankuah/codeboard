// Reddit clip 1: ask a thread which stack to use for a coffee site, drag the comparison table out to the side, zoom
// out and set it neatly beside the thread, then highlight part of the reply and fork a question from it.
import { join } from 'node:path'
import { here, record, threadCard } from '../lib.mjs'
import { OUT } from './common.mjs'
import { cardIds, fitVisible, moveCardTo, newCard } from './util.mjs'

const main = threadCard({ id: 't-coffee', title: 'Coffee website', x: 0, y: 0, w: 540, h: 660 })

await record({
  name: 'chat-fork',
  script: join(here, 'reddit', 'agents.cjs'),
  size: { width: 1440, height: 900 },
  cropToBoard: true,
  encodeOpts: { gifWidth: 960, fps: 12, outDir: OUT },
  project: { name: 'Kettle', cards: [main] },
  before: async ({ page, h }) => {
    await h.card(main.id).locator('.rf-card-title').first().click()
    await h.wait(500)
    await fitVisible(page, h, { maxZoom: 1, duration: 0 })
    await h.wait(400)
  },
  scene: async ({ page, h }) => {
    const thread = h.card(main.id)
    await h.click(thread.getByLabel('Message', { exact: true }))
    await h.type('I want to build a coffee website, what language should I use?')
    await h.wait(250)
    await page.keyboard.press('Enter')
    await h.waitForRun()
    await h.wait(1300)

    // Pick the comparison table and drag it out to the side.
    const before = await cardIds(page)
    const table = thread.locator('.msg.agent .msg-body table').last()
    const tb = await h.boxOf(table)
    await h.click(table, { dx: 40, dy: 14 })
    await h.wait(700)
    const pane = await h.boxOf(page.locator('.react-flow__pane'))
    await h.drag({ x: tb.x + 40, y: tb.y + 14 }, { x: pane.x + 40, y: tb.y - 40 }, { steps: 36, hold: 240 })
    const tableId = await newCard(page, before)
    await h.wait(900)

    // Zoom out, then set the table card neatly to the left of the thread.
    await fitVisible(page, h, { pad: 140, maxZoom: 0.8, duration: 900 })
    await h.wait(300)
    const tbox = await h.boxOf(h.card(tableId))
    const thbox = await h.boxOf(thread)
    const zoom = (await h.cam.get()).zoom
    await moveCardTo(page, h, tableId, { x: thbox.x - tbox.width - 36 * zoom, y: thbox.y })
    await h.wait(700)
    await fitVisible(page, h, { pad: 60, maxZoom: 0.9, duration: 800 })
    await h.wait(500)

    // Highlight a phrase in the reply, then right-click it to fork a side question.
    const phrase = 'add a subscription checkout later without a rewrite'
    const r = await page.evaluate(({ id, phrase }) => {
      const bodies = document.querySelectorAll(`.rf-card[data-frame-id="${id}"] .msg.agent .msg-body`)
      const body = bodies[bodies.length - 1]
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = n.textContent.indexOf(phrase)
        if (i < 0) continue
        const range = document.createRange()
        range.setStart(n, i)
        range.setEnd(n, i + phrase.length)
        const rects = [...range.getClientRects()]
        const a = rects[0]
        const b = rects[rects.length - 1]
        return { x0: a.left + 1, y0: a.top + a.height / 2, x1: b.right - 1, y1: b.top + b.height / 2 }
      }
      return null
    }, { id: main.id, phrase })
    if (!r) throw new Error('Phrase not found in reply')
    await h.moveTo(r.x0, r.y0, 20)
    await h.wait(200)
    await page.mouse.down()
    await h.moveTo(r.x1, r.y1, 30)
    await page.mouse.up()
    await h.wait(600)
    await page.mouse.click(r.x1 - 30, r.y1, { button: 'right' })
    await page.locator('.rf-thread-card.is-fork .message-editor:focus').waitFor()
    await h.wait(400)
    await h.type('Can Astro handle a bean subscription, or do I need Next.js?')
    await page.keyboard.press('Enter')
    await h.wait(700)

    // Zoom out further so the table, the thread and the forked chat are all in view.
    await fitVisible(page, h, { pad: 36, maxZoom: 0.9, duration: 1000 })
    await h.waitForIdle()
    await h.wait(3200)
  },
})
