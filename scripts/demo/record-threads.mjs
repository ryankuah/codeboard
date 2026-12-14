// docs/threads.gif: prompt a thread, the trace streams in, fork from the reply, the fork opens as a subcard.
import { join } from 'node:path'
import { here, record, threadCard } from './lib.mjs'

const main = threadCard({ id: 't-pricing', title: 'Pricing page', x: 0, y: 0, w: 470, h: 540 })

await record({
  name: 'threads',
  script: join(here, 'agents', 'threads.cjs'),
  size: { width: 1200, height: 760 },
  project: {
    name: 'Storefront',
    files: { 'src/pricing.tsx': 'export function Pricing() {}\n', 'src/plans.ts': 'export const plan = { monthly: 24, annual: 288 }\n' },
    cards: [main],
  },
  encodeOpts: { gifWidth: 900, fps: 12 },
  cropToBoard: true,
  before: async ({ h }) => {
    // Select the thread (its message box shows when it's active), then leave room on the right for the fork's panel.
    await h.card(main.id).locator('.rf-card-title').first().click()
    await h.wait(500)
    await h.cam.set({ x: 40, y: 70, zoom: 1.15 })
    await h.wait(400)
  },
  scene: async ({ page, h }) => {
    const thread = h.card(main.id)
    await h.click(thread.getByLabel('Message', { exact: true }))
    await h.type('Add an annual billing toggle to the pricing page')
    await h.wait(200)
    await page.keyboard.press('Enter')
    await h.waitForRun()
    await h.wait(900)

    // Fork from the reply.
    const reply = thread.locator('.msg.agent .msg-body').last()
    const rb = await h.boxOf(reply)
    await h.moveTo(rb.x + 120, rb.y + 30, 18)
    await h.wait(200)
    await page.mouse.click(rb.x + 120, rb.y + 30, { button: 'right' })
    const forkInput = page.locator('.rf-thread-card.is-fork .message-editor:focus')
    await forkInput.waitFor()
    await h.wait(250)
    await h.type('Would a slider read better than a toggle?')
    await page.keyboard.press('Enter')
    await h.wait(400)
    await h.frame([main.id], { padding: 24, maxZoom: 1.1, top: 70 }, 900)
    await h.waitForIdle()
    await h.wait(1200)
    await h.hideSubbar(main.id)
    await h.wait(1800)
  },
})
