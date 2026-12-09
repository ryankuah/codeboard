// docs/pull-out.gif: pick a section of a reply, drag it onto the board as its own card, drop that card into another
// thread and ask about it.
import { join } from 'node:path'
import { agentMsg, here, record, threadCard, userMsg } from './lib.mjs'

const RESEARCH = [
  '## What users told us',
  '',
  '- **73%** of trial users left before connecting a repo.',
  '- Setup took a median of **11 minutes**.',
  '- The top request: *“show me it working first.”*',
  '',
  '## Recommendation',
  '',
  'Lead the landing page with a 30-second demo of an agent shipping a change, and move the feature list below it.',
].join('\n')

const research = threadCard({
  id: 't-research',
  title: 'Onboarding research',
  x: 0,
  y: 0,
  w: 440,
  h: 470,
  messages: [userMsg('Summarize the onboarding interviews'), agentMsg(RESEARCH)],
})
const copy = threadCard({ id: 't-copy', title: 'Landing page copy', x: 480, y: 330, w: 460, h: 400 })

await record({
  name: 'pull-out',
  script: join(here, 'agents', 'pull-out.cjs'),
  size: { width: 1200, height: 760 },
  cropToBoard: true,
  encodeOpts: { gifWidth: 900, fps: 12 },
  project: { name: 'Launch', cards: [research, copy] },
  before: async ({ h }) => {
    await h.card(research.id).locator('.rf-card-title').first().click()
    await h.wait(400)
    await h.cam.set({ x: 40, y: 70, zoom: 1 })
    await h.wait(400)
  },
  scene: async ({ page, h }) => {
    const before = new Set(await page.evaluate(() => [...document.querySelectorAll('.rf-card[data-frame-id]')].map((e) => e.getAttribute('data-frame-id'))))
    // Pick the "Recommendation" section, then drag it out onto bare board.
    const heading = h.card(research.id).locator('.msg.agent h2', { hasText: 'Recommendation' })
    await h.click(heading, { dx: 60 })
    await h.wait(500)
    const hb = await h.boxOf(heading)
    const vp = await h.cam.get()
    const pane = await h.boxOf(page.locator('.react-flow__pane'))
    await h.drag({ x: hb.x + 60, y: hb.cy }, { x: pane.x + vp.x + 720 * vp.zoom, y: pane.y + vp.y + 60 * vp.zoom }, { steps: 34, hold: 220 })
    await page.waitForFunction((ids) => [...document.querySelectorAll('.rf-card[data-frame-id]')].some((e) => !ids.includes(e.getAttribute('data-frame-id'))), [...before])
    const docId = await page.evaluate((ids) => [...document.querySelectorAll('.rf-card[data-frame-id]')].map((e) => e.getAttribute('data-frame-id')).find((id) => !ids.includes(id)), [...before])
    await h.wait(900)

    // Bring the new card and the second thread into view, then drop the card into that thread.
    await h.frame([docId, copy.id], { padding: 30, maxZoom: 1, top: 70 }, 1000)
    const grab = await h.grabPoint(docId)
    const target = await h.boxOf(h.card(copy.id).locator('.card-main-col'))
    await h.drag(grab, { x: target.cx, y: target.cy + 40 }, { steps: 30, hold: 200 })
    await h.card(copy.id).locator('.composer-refs').waitFor({ timeout: 5000 })
    await h.wait(500)
    await h.click(h.card(copy.id).getByLabel('Message', { exact: true }))
    await h.type('Write the hero section around this')
    await page.keyboard.press('Enter')
    await h.waitForRun()
    await h.wait(2000)
  },
})
