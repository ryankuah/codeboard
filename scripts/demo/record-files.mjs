// docs/files.gif: Markdown, Word, spreadsheet, PDF and code files as cards; an agent edits the essay and its card
// updates while you watch.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { fileCard, here, record, threadCard } from './lib.mjs'
import { makeDocx, makeXlsx } from './fixtures/office.mjs'

const require = createRequire(import.meta.url)
const { INTRO_OLD } = require('./agents/files.cjs')

const ESSAY = `# Notes on remote teams

${INTRO_OLD}

When that went away, the teams that did well were the ones that wrote things down. Decisions moved into documents, and documents became the place where work actually happened.

## Writing is the new hallway

A good doc does what the hallway did, but for everyone at once and on the record.
`

const SERVER = `import { Hono } from 'hono'
import { db } from './db'

const app = new Hono()

// Join the waitlist: one row per email.
app.post('/api/waitlist', async (c) => {
  const { email } = await c.req.json()
  if (!email?.includes('@')) return c.json({ error: 'Invalid email' }, 400)
  await db.insert('signups', { email, created_at: Date.now() })
  return c.json({ ok: true })
})

export default app
`

const REPORT = `<!doctype html><meta charset="utf-8"><style>
body{font:15px/1.55 Georgia,serif;color:#222;margin:56px 64px}h1{font:700 30px Helvetica,sans-serif;margin:0 0 6px}
.sub{color:#777;font:13px Helvetica,sans-serif;margin-bottom:28px}h2{font:700 17px Helvetica,sans-serif;margin:26px 0 8px}
.bars{display:flex;gap:18px;align-items:flex-end;height:150px;margin:18px 0 6px}.bars div{flex:1;background:#e8954f;border-radius:4px 4px 0 0}
.lbl{display:flex;gap:18px;font:12px Helvetica,sans-serif;color:#666}.lbl span{flex:1;text-align:center}</style>
<h1>Developer tools market, 2026</h1><div class="sub">Research summary · 4 pages</div>
<p>Teams now run several AI agents side by side. The bottleneck has moved from writing code to keeping track of what each agent is doing and why.</p>
<h2>Agents per developer</h2><div class="bars"><div style="height:22%"></div><div style="height:41%"></div><div style="height:68%"></div><div style="height:93%"></div></div>
<div class="lbl"><span>2023</span><span>2024</span><span>2025</span><span>2026</span></div>
<h2>What teams asked for</h2><p>Shared context between agents, a way to see work in progress, and fewer places to look.</p>`

const essay = fileCard({ id: 'f-essay', kind: 'doc', title: 'essay', file: 'essay.md', x: 0, y: 0, w: 460, h: 400 })
const proposal = fileCard({ id: 'f-proposal', kind: 'docx', title: 'proposal', file: 'proposal.docx', x: 500, y: 0, w: 480, h: 400 })
const budget = fileCard({ id: 'f-budget', kind: 'sheet', title: 'budget', file: 'budget.xlsx', x: 1020, y: 0, w: 540, h: 400 })
const report = fileCard({ id: 'f-report', kind: 'pdf', title: 'market-research', file: 'market-research.pdf', x: 500, y: 440, w: 480, h: 420 })
const server = fileCard({ id: 'f-server', kind: 'code', title: 'server', file: 'src/server.ts', x: 1020, y: 440, w: 540, h: 380 })
const editor = threadCard({ id: 't-edit', title: 'Edit the essay', x: 0, y: 440, w: 460, h: 380 })

await record({
  name: 'files',
  script: join(here, 'agents', 'files.cjs'),
  size: { width: 1200, height: 760 },
  cropToBoard: true,
  encodeOpts: { gifWidth: 900, fps: 10 },
  project: {
    name: 'Writing',
    files: {
      'essay.md': ESSAY,
      'src/server.ts': SERVER,
      'proposal.docx': await makeDocx([
        { text: 'Proposal: Q3 onboarding', style: 'Title' },
        { text: 'Summary', style: 'Heading1' },
        { text: 'Most trial users leave before they see the product work. We propose replacing the setup tour with a 30-second live demo, then guiding people to connect their own repository.' },
        { text: 'Goals', style: 'Heading1' },
        { text: 'Raise trial-to-active from 27% to 40% by the end of Q3, and halve the median setup time.' },
      ]),
      'budget.xlsx': await makeXlsx(
        'Q3',
        [
          ['Item', 'Jul', 'Aug', 'Sep'],
          ['Design', 4200, 3800, 2500],
          ['Engineering', 18000, 19500, 21000],
          ['Video demo', 0, 3500, 1200],
          ['Ads', 2500, 2500, 4000],
        ],
        { widths: [18, 10, 10, 10] },
      ),
    },
    cards: [essay, proposal, budget, report, server, editor],
  },
  before: async ({ app, ws, h }) => {
    // The PDF is printed by Electron itself; its card loads it as soon as it lands.
    const b64 = await app.evaluate(async ({ BrowserWindow }, html) => {
      const w = new BrowserWindow({ show: false })
      await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
      const pdf = await w.webContents.printToPDF({ pageSize: 'Letter', printBackground: true })
      w.destroy()
      return pdf.toString('base64')
    }, REPORT)
    writeFileSync(join(ws.repo, 'market-research.pdf'), Buffer.from(b64, 'base64'))
    await h.wait(2500)
    await h.cam.fit([], { padding: 30, top: 70 })
    await h.wait(1500)
  },
  scene: async ({ page, h }) => {
    await h.wait(1200)
    for (const c of [proposal, budget, report, server]) {
      await h.frame([c.id], { padding: 40, maxZoom: 1.15, top: 70 }, 750)
      await h.wait(650)
    }
    await h.frame([essay.id, editor.id], { padding: 30, maxZoom: 1, top: 70 }, 900)
    // Drag the essay into the thread and ask for an edit; the card follows the file as the agent writes it.
    await h.card(editor.id).locator('.rf-card-title').first().click()
    await h.wait(300)
    const grab = await h.grabPoint(essay.id)
    const target = await h.boxOf(h.card(editor.id).locator('.card-main-col'))
    await h.drag(grab, { x: target.cx, y: target.cy }, { steps: 26, hold: 180 })
    await h.card(editor.id).locator('.composer-refs').waitFor({ timeout: 5000 })
    await h.click(h.card(editor.id).getByLabel('Message', { exact: true }))
    await h.type('Tighten the intro paragraph')
    await page.keyboard.press('Enter')
    await h.waitForRun()
    await h.wait(2200)
  },
})
