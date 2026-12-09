// docs/previews.gif: a desktop browser, a phone-width browser and an iOS Simulator reload together after one change.
// Before recording: boot an iOS simulator and open http://localhost:5173 in its Safari (see scripts/demo/README.md).
// Set CODEBOARD_DEMO_UDID to that simulator's id.
import { join } from 'node:path'
import { browserCard, here, record, threadCard } from './lib.mjs'
import { SITE_FILES, startSite } from './site.mjs'

const udid = process.env.CODEBOARD_DEMO_UDID
if (!udid) throw new Error('Set CODEBOARD_DEMO_UDID to a booted simulator with Safari open on http://localhost:5173')

const URL = 'http://localhost:5173'
const desktop = browserCard({ id: 'br-desktop', title: 'localhost:5173', url: URL, x: 0, y: 0, w: 660, h: 440 })
const phone = browserCard({ id: 'br-phone', title: 'localhost:5173 · phone', url: URL, mobile: true, x: 690, y: 0, w: 370, h: 760 })
const device = {
  id: 'dv-iphone',
  kind: 'device',
  title: 'iPhone 17',
  body: '',
  props: { deviceId: udid, platform: 'ios', deviceName: 'iPhone 17', osVersion: 'iOS 26.5' },
  x: 1090,
  y: 0,
  cardW: 380,
  cardH: 760,
  createdAt: Date.now(),
  updatedAt: Date.now(),
}
const thread = threadCard({ id: 't-site', title: 'Landing page', x: 0, y: 470, w: 660, h: 290 })

let site
try {
  await record({
    name: 'previews',
    script: join(here, 'agents', 'previews.cjs'),
    size: { width: 1200, height: 760 },
    cropToBoard: true,
    encodeOpts: { gifWidth: 900, fps: 10 },
    project: { name: 'Orbit', files: SITE_FILES, cards: [desktop, phone, device, thread] },
    prepare: async ({ ws }) => {
      site = await startSite({ dir: join(ws.repo, 'site'), port: 5173 })
    },
    before: async ({ page, h }) => {
      await h.cam.fit([], { padding: 20, top: 66 })
      // Wait for the simulator stream and both browser pages.
      await page.locator('.device-stream[data-streaming="true"]').waitFor({ timeout: 90_000 })
      await h.wait(3000)
      await h.card(thread.id).locator('.rf-card-title').first().click()
      await h.wait(500)
      await h.cam.fit([], { padding: 20, top: 66 })
      await h.wait(600)
    },
    scene: async ({ page, h }) => {
      await h.wait(1200)
      await h.frame([thread.id], { padding: 40, maxZoom: 1.1, top: 70 }, 800)
      await h.click(h.card(thread.id).getByLabel('Message', { exact: true }))
      await h.type('Make the headline “Ship in minutes, not weeks.”')
      await page.keyboard.press('Enter')
      await h.wait(900)
      await h.frame([], { padding: 20, top: 66 }, 900)
      await h.waitForIdle()
      await h.wait(3200)
    },
  })
} finally {
  await site?.close()
}
