// docs/widgets.gif: ask for a widget and it's built from the project's database; a deploy widget goes from Building to
// Ready; a button runs the test suite.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { here, record, threadCard, widgetCard } from './lib.mjs'
import { initWaitlistDb } from './site.mjs'

const require = createRequire(import.meta.url)
const { DEPLOY_WIDGET, TESTS_WIDGET, DEPLOY_SCRIPT, testFiles } = require('./fixtures/widgets.cjs')

const thread = threadCard({ id: 't-widgets', title: 'Dashboards', x: 0, y: 0, w: 430, h: 400 })
const deploy = widgetCard({ id: 'el-deploy', title: 'Deploy status', html: DEPLOY_WIDGET, x: 0, y: 430, w: 430, h: 210 })
const tests = widgetCard({ id: 'el-tests', title: 'Tests', html: TESTS_WIDGET, x: 460, y: 430, w: 400, h: 210 })

await record({
  name: 'widgets',
  script: join(here, 'agents', 'widgets.cjs'),
  size: { width: 1200, height: 760 },
  cropToBoard: true,
  encodeOpts: { gifWidth: 900, fps: 10 },
  project: {
    name: 'Orbit',
    files: { 'scripts/deploy.mjs': DEPLOY_SCRIPT, 'package.json': '{ "name": "orbit", "type": "module", "scripts": { "test": "node --test tests/" } }\n', ...testFiles() },
    cards: [thread, deploy, tests],
  },
  prepare: async ({ ws }) => {
    initWaitlistDb(join(ws.repo, 'data', 'waitlist.db'), [['maya@lumen.dev', 52], ['jordan@acme.io', 38], ['sam@pixelhaus.co', 21], ['li.wei@northwind.ai', 9]])
  },
  before: async ({ h }) => {
    await h.wait(1500)
    await h.card(thread.id).locator('.rf-card-title').first().click()
    await h.wait(400)
    await h.cam.set({ x: 30, y: 66, zoom: 1 })
    await h.wait(500)
  },
  scene: async ({ page, ws, h }) => {
    await h.click(h.card(thread.id).getByLabel('Message', { exact: true }))
    await h.type('Make me a widget with the newest waitlist signups')
    await page.keyboard.press('Enter')
    await h.waitForRun()
    await h.wait(700)
    await h.hideSubbar(thread.id)
    await h.wait(300)
    await h.frame([thread.id, deploy.id, tests.id], { padding: 24, maxZoom: 1, top: 66 }, 800)
    await h.wait(900)
    // Deploy from the widget; a new signup lands while it builds.
    // A widget takes clicks once its card is selected.
    await h.click(h.card(deploy.id).locator('.rf-card-title').first())
    await h.wait(350)
    await h.clickInFrame(deploy.id, '#go')
    await h.wait(1200)
    execFileSync('sqlite3', [join(ws.repo, 'data', 'waitlist.db'), "INSERT INTO signups(email, created_at) VALUES('ana@brightside.studio', datetime('now'));"])
    await h.wait(2600)
    await h.click(h.card(tests.id).locator('.rf-card-title').first())
    await h.wait(350)
    await h.clickInFrame(tests.id, '#run')
    await h.wait(3200)
  },
})
