// Reddit clip: a live widget counting what's on the board, with a thread to its right. Ask for a broken-link checker;
// it opens on the thread's right (clear of the monitor), then gets dragged off into its own card, all in one view.
import { join } from 'node:path'
import { here, record, threadCard, widgetCard } from '../lib.mjs'
import { startSite } from '../site.mjs'
import { OUT, PORT, filesFrom, widgetHtml } from './common.mjs'
import { cardIds, fitVisible, moveCardTo, newCard } from './util.mjs'

const thread = threadCard({ id: 't-health', title: 'Pre-launch checks', x: 0, y: 0, w: 460, h: 560 })
const monitor = widgetCard({ id: 'el-monitor', title: 'Live board monitor', html: widgetHtml('el-28f6c5ec'), x: -600, y: 0, w: 560, h: 560 })

let site
try {
  await record({
    name: 'widgets',
    script: join(here, 'reddit', 'agents.cjs'),
    size: { width: 1440, height: 900 },
    cropToBoard: true,
    encodeOpts: { gifWidth: 960, fps: 12, outDir: OUT },
    project: { name: 'Kettle', files: { ...filesFrom('kettle/site'), ...filesFrom('kettle/data') }, cards: [thread, monitor] },
    prepare: async ({ ws }) => {
      site = await startSite({ dir: join(ws.repo, 'kettle', 'site'), port: PORT })
    },
    before: async ({ page, h }) => {
      await h.wait(1500)
      await page.locator('.react-flow__pane').click({ position: { x: 900, y: 60 } })
      await page.keyboard.press('Escape')
      await page.keyboard.press('v')
      await h.card(thread.id).locator('.rf-card-title').first().click()
      await h.wait(400)
      await fitVisible(page, h, { pad: 60, maxZoom: 1, duration: 0 })
      await h.wait(3500) // let the monitor widget take its first reading
    },
    scene: async ({ page, h }) => {
      const before = await cardIds(page)
      await h.click(h.card(thread.id).getByLabel('Message', { exact: true }))
      await h.type('Make a widget that checks the site for broken links and leftover TODOs')
      await page.keyboard.press('Enter')
      await h.waitForRun()
      const health = await newCard(page, before)
      await h.wait(2200)

      // Pull back, then drag the new widget off the thread into its own card on the thread's right.
      await fitVisible(page, h, { pad: 60, maxZoom: 0.62, duration: 900 })
      const zoom = (await h.cam.get()).zoom
      const tb = await h.boxOf(h.card(thread.id))
      const want = () => h.boxOf(h.card(thread.id)).then((t) => ({ x: t.x + t.width + 40 * zoom, y: t.y }))
      await moveCardTo(page, h, health, { x: tb.x + tb.width + 110 * zoom, y: tb.y + 70 * zoom })
      await h.wait(600)
      // A panel's drag is measured at its own scale until it detaches, so settle it exactly with a second drag.
      const target = await want()
      const hb = await h.boxOf(h.card(health))
      if (Math.abs(hb.x - target.x) > 4 || Math.abs(hb.y - target.y) > 4) await moveCardTo(page, h, health, target, { steps: 24, hold: 140 })
      await h.wait(900)
      await fitVisible(page, h, { pad: 36, maxZoom: 1, duration: 1000 })
      await h.wait(1500)

      // Run it from the widget (a widget takes clicks once its card is selected).
      await h.click(h.card(health).locator('.rf-card-title').first())
      await h.wait(350)
      await h.clickInFrame(health, '#run')
      await h.wait(4000)
    },
  })
} finally {
  await site?.close()
}
