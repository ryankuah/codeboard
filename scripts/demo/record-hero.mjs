// docs/hero.gif: launch a waitlist page from one board. Prompt a thread, the desktop and phone previews update, fork a
// side question, ask for a signups widget, submit the form on the phone and see the row appear, deploy, zoom out.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { browserCard, here, record, threadCard, widgetCard } from './lib.mjs'
import { SITE_FILES, initWaitlistDb, startSite } from './site.mjs'

const require = createRequire(import.meta.url)
const { DEPLOY_WIDGET, DEPLOY_SCRIPT } = require('./fixtures/widgets.cjs')

const URL = 'http://localhost:5173'
const desktop = browserCard({ id: 'br-desktop', title: 'localhost:5173', url: URL, x: 0, y: 0, w: 660, h: 430 })
const deploy = widgetCard({ id: 'el-deploy', title: 'Deploy status', html: DEPLOY_WIDGET, x: 690, y: 0, w: 380, h: 210 })
const phone = browserCard({ id: 'br-phone', title: 'Phone', url: URL, mobile: true, x: 1100, y: 0, w: 370, h: 760 })
const thread = threadCard({ id: 't-waitlist', title: 'Waitlist page', x: 0, y: 460, w: 460, h: 360 })
const all = [desktop.id, deploy.id, phone.id, thread.id]

let site
try {
  await record({
    name: 'hero',
    script: join(here, 'agents', 'hero.cjs'),
    size: { width: 1440, height: 900 },
    encodeOpts: { gifWidth: 1100, fps: 10, maxGifMB: 9.5 },
    project: {
      name: 'Orbit',
      files: {
        ...SITE_FILES,
        'src/server.ts': "import { Hono } from 'hono'\nimport { db } from './db'\n\nconst app = new Hono()\n\nexport default app\n",
        'scripts/deploy.mjs': DEPLOY_SCRIPT,
        'package.json': '{ "name": "orbit", "type": "module" }\n',
      },
      cards: [desktop, deploy, phone, thread],
    },
    prepare: async ({ ws }) => {
      const db = join(ws.repo, 'data', 'waitlist.db')
      initWaitlistDb(db, [['maya@lumen.dev', 52], ['jordan@acme.io', 38], ['sam@pixelhaus.co', 21], ['li.wei@northwind.ai', 9]])
      site = await startSite({ dir: join(ws.repo, 'site'), port: 5173, db })
    },
    before: async ({ h }) => {
      await h.wait(2500)
      await h.cam.fit(all, { padding: 28, top: 70 })
      await h.wait(800)
    },
    scene: async ({ page, h }) => {
      await h.wait(1500)

      // 1. Ask for a change; the previews reload as the agent works.
      await h.caption('<b>Ask</b> an agent for a change')
      await h.frame([thread.id], { padding: 40, maxZoom: 1.15, top: 80 }, 800)
      await h.click(h.card(thread.id).locator('.rf-card-title').first())
      await h.wait(250)
      await h.click(h.card(thread.id).getByLabel('Message', { exact: true }))
      await h.type('Add a waitlist form that saves emails to the database', 30)
      await page.keyboard.press('Enter')
      await h.wait(1200)
      await h.caption('Your previews <b>reload</b> as it works')
      await h.frame(all, { padding: 28, top: 70 }, 900)
      await h.waitForIdle()
      await h.wait(1600)

      // 2. Fork a side question from the reply.
      await h.caption('<b>Fork</b> a side question into a subcard')
      await h.frame([thread.id], { padding: 40, maxZoom: 1.1, top: 80 }, 700)
      const reply = h.card(thread.id).locator('.msg.agent .msg-body').last()
      const rb = await h.boxOf(reply)
      await h.moveTo(rb.x + 90, rb.y + 14, 16)
      await page.mouse.click(rb.x + 90, rb.y + 14, { button: 'right' })
      await page.locator('.rf-thread-card.is-fork .message-editor:focus').waitFor()
      await h.type('What about spam protection?', 30)
      await page.keyboard.press('Enter')
      await h.wait(500)
      await h.frame([thread.id], { padding: 30, maxZoom: 1, top: 80 }, 700)
      await h.waitForIdle()
      await h.wait(800)
      await h.hideSubbar(thread.id)
      await h.wait(500)

      // 3. Ask for a widget built on the project's database.
      await h.caption('Ask for a <b>widget</b> on your own data')
      await h.click(h.card(thread.id).locator('.rf-card-title').first())
      await h.wait(200)
      await h.click(h.card(thread.id).getByLabel('Message', { exact: true }))
      await h.type('Make me a widget with the newest waitlist signups', 28)
      await page.keyboard.press('Enter')
      await h.waitForRun()
      await h.wait(500)
      await h.hideSubbar(thread.id)
      await h.wait(400)

      // 4. Sign up from the phone preview; the row appears in the widget.
      await h.caption('<b>Try it</b>, and watch the data arrive')
      await h.frame(all, { padding: 28, top: 70 }, 900)
      await h.fillInBrowser(phone.id, { field: 'input[name=email]', text: 'ana@brightside.studio', submit: '#waitlist button' })
      await h.wait(2400)

      // 5. Deploy; the deploy widget goes from Building to Ready.
      await h.caption('<b>Deploy</b> without leaving the board')
      await h.click(h.card(thread.id).locator('.rf-card-title').first())
      await h.wait(200)
      await h.click(h.card(thread.id).getByLabel('Message', { exact: true }))
      await h.type('Deploy it', 40)
      await page.keyboard.press('Enter')
      await h.wait(400)
      await h.frame(all, { padding: 28, top: 70 }, 700)
      await h.waitForIdle()
      await h.wait(1500)
      await h.caption('')
      await h.frame([], { padding: 40, top: 70 }, 1100)
      await h.wait(900)
      await h.endCard()
      await h.wait(2200)
    },
  })
} finally {
  await site?.close()
}
