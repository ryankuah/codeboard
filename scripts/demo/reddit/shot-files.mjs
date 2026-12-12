// Reddit image: Word, PDF, spreadsheet and PowerPoint files from the Kettle project open as cards on one board.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, fileCard, helpers, launch, seedProject } from '../lib.mjs'
import { OUT, kettleDocs } from './common.mjs'

const docs = 'kettle/docs'
const cards = [
  fileCard({ id: 'f-plan', kind: 'docx', title: 'Launch Plan', file: `${docs}/Launch Plan.docx`, x: 0, y: 0, w: 620, h: 520 }),
  fileCard({ id: 'f-pitch', kind: 'slides', title: 'Seed Pitch', file: `${docs}/Seed Pitch.pptx`, x: 650, y: 0, w: 800, h: 520 }),
  fileCard({ id: 'f-budget', kind: 'sheet', title: 'Launch Budget', file: `${docs}/Launch Budget.xlsx`, x: 0, y: 550, w: 800, h: 480 }),
  fileCard({ id: 'f-interviews', kind: 'pdf', title: 'Customer Interviews', file: `${docs}/Customer Interviews.pdf`, x: 830, y: 550, w: 620, h: 480 }),
]
const files = await kettleDocs()
const ws = seedProject({ name: 'Kettle', files, cards })
ws.name = 'Kettle'
const { app, page } = await launch(ws, { size: { width: 1600, height: 1000 } })
try {
  const h = helpers(page)
  await page.addStyleTag({ content: '.crumb-path { display: none !important; }' })
  await h.wait(5000)
  await h.cam.fit([], { padding: 28, top: 20 })
  await h.wait(3500)
  const r = await page.evaluate(() => {
    const b = document.querySelector('.react-flow').getBoundingClientRect()
    return { x: b.left, y: b.top, width: b.width, height: b.height - 70 }
  })
  mkdirSync(OUT, { recursive: true })
  const path = join(OUT, 'files.png')
  await page.screenshot({ path, clip: r })
  console.log('Wrote', path)
} finally {
  await app.close()
  cleanup(ws)
}
