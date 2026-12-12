// Reddit clip: the Kettle Word doc, spreadsheet, slides and PDF as cards. Type into the doc, change a budget cell
// (totals recalculate), ask an agent to update the deck (the slides redraw), then page through the PDF.
import { join } from 'node:path'
import { fileCard, here, record, threadCard } from '../lib.mjs'
import { OUT, kettleDocs } from './common.mjs'

const docs = 'kettle/docs'
const plan = fileCard({ id: 'f-plan', kind: 'docx', title: 'Launch Plan', file: `${docs}/Launch Plan.docx`, x: 0, y: 0, w: 620, h: 520 })
const pitch = fileCard({ id: 'f-pitch', kind: 'slides', title: 'Seed Pitch', file: `${docs}/Seed Pitch.pptx`, x: 650, y: 0, w: 760, h: 520 })
const budget = fileCard({ id: 'f-budget', kind: 'sheet', title: 'Launch Budget', file: `${docs}/Launch Budget.xlsx`, x: 0, y: 550, w: 800, h: 460 })
const interviews = fileCard({ id: 'f-interviews', kind: 'pdf', title: 'Customer Interviews', file: `${docs}/Customer Interviews.pdf`, x: 830, y: 550, w: 580, h: 460 })
const thread = threadCard({ id: 't-deck', title: 'Deck edits', x: 1440, y: 0, w: 440, h: 520 })

await record({
  name: 'files',
  script: join(here, 'reddit', 'agents.cjs'),
  size: { width: 1440, height: 900 },
  cropToBoard: true,
  encodeOpts: { gifWidth: 960, fps: 10, outDir: OUT },
  project: { name: 'Kettle', files: await kettleDocs(), cards: [plan, pitch, budget, interviews, thread] },
  before: async ({ page, h }) => {
    await h.wait(5000)
    await page.keyboard.press('Escape')
    await h.cam.fit([plan.id, pitch.id, budget.id, interviews.id], { padding: 28, top: 20 })
    await h.wait(1500)
  },
  scene: async ({ page, h }) => {
    await h.wait(1500)

    // 1. Word: add a goal.
    await h.frame([plan.id], { padding: 30, maxZoom: 1.1, top: 30 }, 900)
    await h.click(h.card(plan.id).locator('.rf-card-title').first())
    await h.wait(400)
    const end = await page.evaluate((id) => {
      const root = document.querySelector(`.rf-card[data-frame-id="${id}"]`)
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.textContent.includes('Southeast')) continue
        const r = document.createRange()
        r.setStart(n, n.textContent.length)
        r.setEnd(n, n.textContent.length)
        const b = r.getBoundingClientRect()
        return { x: b.right + 2, y: b.top + b.height / 2 }
      }
      return null
    }, plan.id)
    if (!end) throw new Error('Goal text not found in the Word card')
    await h.moveTo(end.x, end.y, 20)
    await h.wait(150)
    await page.mouse.click(end.x, end.y)
    await h.wait(300)
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await h.type('Launch referrals: one free bag for every friend who subscribes.', 34)
    await h.wait(1200)

    // 2. Spreadsheet: change a cell; the totals recalculate.
    await h.frame([budget.id], { padding: 30, maxZoom: 1.1, top: 30 }, 900)
    await h.click(h.card(budget.id).locator('.rf-card-title').first())
    await h.wait(500)
    // Double-click B2 (Paid social, Dec) to edit it. The grid is a canvas: B2 sits 262×58 layout px into it.
    const at = await page.evaluate((id) => {
      const canvas = [...document.querySelectorAll(`.rf-card[data-frame-id="${id}"] canvas`)].sort((a, b) => b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight)[0]
      if (!canvas) return null
      const r = canvas.getBoundingClientRect()
      const s = r.width / canvas.offsetWidth
      return { x: r.left + 262 * s, y: r.top + 58 * s }
    }, budget.id)
    if (!at) throw new Error('Sheet grid not found')
    await h.moveTo(at.x, at.y, 20)
    await page.mouse.click(at.x, at.y)
    await h.wait(500)
    await page.mouse.dblclick(at.x, at.y)
    await h.wait(400)
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Backspace')
      await h.wait(90)
    }
    await h.type('3200', 110)
    await page.keyboard.press('Enter')
    await h.wait(1800)

    // 3. Slides: an agent edits the deck, and the card redraws.
    await h.frame([pitch.id, thread.id], { padding: 30, maxZoom: 1, top: 30 }, 900)
    await h.click(h.card(thread.id).locator('.rf-card-title').first())
    await h.wait(300)
    await h.click(h.card(thread.id).getByLabel('Message', { exact: true }))
    await h.type('Change the title slide to Series A · March 2027')
    await page.keyboard.press('Enter')
    await h.waitForRun()
    await h.wait(2500)

    // 4. PDF: page through the interviews.
    await h.frame([interviews.id], { padding: 30, maxZoom: 1.1, top: 30 }, 900)
    await h.click(h.card(interviews.id).locator('.rf-card-title').first())
    await h.wait(400)
    const pb = await h.boxOf(h.card(interviews.id))
    await h.moveTo(pb.cx + 60, pb.cy + 40, 16)
    for (let i = 0; i < 8; i++) {
      await page.mouse.wheel(0, 90)
      await h.wait(110)
    }
    await h.wait(900)
    await h.click(h.card(interviews.id).getByLabel('Zoom in'))
    await h.wait(1300)

    await h.frame([plan.id, pitch.id, budget.id, interviews.id, thread.id], { padding: 28, top: 20 }, 1000)
    await h.wait(3000)
  },
})
