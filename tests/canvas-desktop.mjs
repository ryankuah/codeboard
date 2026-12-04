import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron } from 'playwright-core'

const data = await mkdtemp(join(tmpdir(), 'codeboard-canvas-desktop-'))
const shots = process.env.CODEBOARD_SHOTS
if (shots) await mkdir(shots, { recursive: true })

const env = {
  ...process.env,
  CODEBOARD_DATA_DIR: data,
  CODEBOARD_AGENT: 'fake',
  CODEBOARD_AGENT_RUN_MS: '250',
}
delete env.ELECTRON_RUN_AS_NODE

const errors = []
let app

async function launch(launchEnv = env) {
  app = await _electron.launch({ args: ['.'], env: launchEnv })
  const page = await app.firstWindow()
  page.on('pageerror', (e) => errors.push(e.message))
  return page
}

async function shot(page, name, waitMs = 200) {
  if (!shots) return
  if (waitMs) await page.waitForTimeout(waitMs)
  await page.screenshot({ path: join(shots, `${name}.png`) })
}

try {
  let page = await launch()

  // 1. Seeded Toddler Stage board loads automatically into the separate boards folder.
  const toddlerCard = page.locator('article[data-element-id="toddler-stage"]')
  await toddlerCard.waitFor({ timeout: 15_000 })
  const boardFiles = await readdir(join(data, 'boards', 'life-toddler-stage'))
  assert.ok(boardFiles.includes('board.json'), 'board saved to isolated boards/<id>/board.json')

  // Verify Toddler Event derived tagging on event detail nodes.
  const pacifierCard = page.locator('article[data-element-id="your-new-pacifier"]')
  await pacifierCard.locator('.derived-tag', { hasText: 'Toddler Event' }).waitFor()
  await pacifierCard.locator('.rel-chip', { hasText: 'Toddler Stage' }).waitFor()
  await pacifierCard.locator('.rel-chip', { hasText: 'Event' }).waitFor()

  // Verify blue element links vs purple AI question highlights have distinct visual styles.
  const blueLink = toddlerCard.locator('a.clink-element', { hasText: 'Your new pacifier' }).first()
  const purpleQa = toddlerCard.locator('a.clink-question', { hasText: '2×2 picture-choice grid' }).first()
  await blueLink.waitFor()
  await purpleQa.waitFor()
  const [blueColor, purpleColor] = await Promise.all([
    blueLink.evaluate((el) => getComputedStyle(el).color),
    purpleQa.evaluate((el) => getComputedStyle(el).color),
  ])
  assert.notEqual(blueColor, purpleColor, 'element links and AI question highlights use distinct colors')
  await shot(page, '01-seeded-toddler-board', 350)

  // 2. Clicking a blue hyperlink opens a live copy peek right next to the text with a Jump button.
  await blueLink.click()
  const peek = page.getByRole('dialog', { name: 'Preview of Your new pacifier' })
  await peek.waitFor()
  await peek.getByText('Toddler Event').waitFor()
  await peek.getByText('The duck one').waitFor()
  await shot(page, '02-peek-linked-element', 250)

  // Clicking Jump moves the viewport to the target element and closes the peek.
  const worldBefore = await page.locator('.canvas-world').evaluate((el) => el.style.transform)
  await peek.getByRole('button', { name: 'Jump' }).click()
  await peek.waitFor({ state: 'detached' })
  await page.waitForTimeout(360)
  const worldAfter = await page.locator('.canvas-world').evaluate((el) => el.style.transform)
  assert.notEqual(worldBefore, worldAfter, 'Jump moves the viewport')
  await shot(page, '03-after-jump', 200)

  // 3. Free placement: drag an element freely to new coordinates and verify persistence.
  const beforeStyle = await pacifierCard.evaluate((el) => ({ left: el.style.left, top: el.style.top }))
  const headerBox = await pacifierCard.locator('.ccard-head').boundingBox()
  await page.mouse.move(headerBox.x + 60, headerBox.y + 14)
  await page.mouse.down()
  await page.mouse.move(headerBox.x + 190, headerBox.y + 110, { steps: 8 })
  await page.mouse.up()
  await page.waitForTimeout(350)
  const afterStyle = await pacifierCard.evaluate((el) => ({ left: el.style.left, top: el.style.top }))
  assert.notEqual(beforeStyle.left, afterStyle.left, 'dragging element updates x coordinate')
  assert.notEqual(beforeStyle.top, afterStyle.top, 'dragging element updates y coordinate')

  // 4. Clicking a purple Q&A highlight shows the saved question and answer.
  await page.getByRole('list', { name: 'Canvas elements' }).getByRole('button', { name: /Toddler Stage/ }).click()
  await page.waitForTimeout(350)
  await purpleQa.click()
  const qaDialog = page.getByRole('dialog', { name: /AI Q&A/ })
  await qaDialog.waitFor()
  await qaDialog.getByText('Which toddler events use the 2×2 picture-choice grid').waitFor()
  await qaDialog.getByText('Five toddler item-selection events').waitFor()
  await shot(page, '04-purple-qa-popover', 250)
  await page.keyboard.press('Escape')
  await qaDialog.waitFor({ state: 'detached' })

  // 5. Manual editing + Highlight & Right-click -> Link to element with relationship.
  await page.getByRole('button', { name: 'Edit Toddler Stage' }).click()
  const editor = toddlerCard.getByRole('textbox', { name: 'Markdown content of Toddler Stage' })
  await editor.waitFor()
  const originalBody = await editor.inputValue()
  await editor.fill('Custom note: Starting kindergarten marks age 3.\n\n' + originalBody)
  await page.getByRole('button', { name: 'Done editing Toddler Stage' }).click()
  await toddlerCard.getByText('Starting kindergarten marks age 3.').waitFor()

  // Highlight "Starting kindergarten" in rendered view and right-click -> Link to element...
  const targetPara = toddlerCard.locator('p', { hasText: 'Starting kindergarten marks age 3.' })
  await targetPara.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      const idx = node.textContent.indexOf('Starting kindergarten')
      if (idx >= 0) {
        const range = document.createRange()
        range.setStart(node, idx)
        range.setEnd(node, idx + 'Starting kindergarten'.length)
        const sel = window.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        break
      }
    }
  })
  const paraBox = await targetPara.boundingBox()
  await page.mouse.click(paraBox.x + 120, paraBox.y + 8, { button: 'right' })
  await shot(page, '05a-context-menu', 200)
  await page.getByRole('menuitem', { name: /Link to element/ }).click()
  const linkDialog = page.getByRole('dialog', { name: 'Link to element' })
  await linkDialog.waitFor()
  await linkDialog.getByRole('button', { name: 'part of', exact: true }).click()
  await linkDialog.getByRole('button', { name: /Create “Starting kindergarten” & link/ }).click()
  await linkDialog.waitFor({ state: 'detached' })

  // Verify the new element was created with derived tag "Toddler" and linked in blue!
  const kgCard = page.locator('article[data-element-id="starting-kindergarten"]')
  await kgCard.waitFor()
  await kgCard.locator('.derived-tag', { hasText: 'Toddler' }).waitFor()
  const kgLink = toddlerCard.locator('a.clink-element', { hasText: 'Starting kindergarten' })
  await kgLink.waitFor()

  // 6. Add fake AI connection, then test highlight + right-click -> Ask AI question (purple highlight) & Edit with AI!
  await page.getByRole('button', { name: 'Add connection' }).click()
  const connDialog = page.getByRole('dialog', { name: 'Connections' })
  await connDialog.getByRole('button', { name: 'Add connection' }).click()
  await connDialog.waitFor({ state: 'hidden' })

  // Right-click on the existing blue link "Starting kindergarten" -> Ask AI about this... (creates combined link + Q&A!)
  await kgLink.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Ask AI about this…' }).click()
  const aiDialog = page.getByRole('dialog', { name: /Ask AI about Toddler Stage/ })
  await aiDialog.waitFor()
  await aiDialog.getByRole('textbox', { name: 'Ask a question' }).fill('When does kindergarten start?')
  await aiDialog.getByRole('button', { name: 'Ask AI' }).click()
  await aiDialog.waitFor({ state: 'detached' })

  // Popover shows BOTH linked element (+ Jump) AND the AI answer!
  const combinedPeek = page.getByRole('dialog', { name: 'Preview of Starting kindergarten' })
  await combinedPeek.waitFor()
  await combinedPeek.getByRole('button', { name: 'Jump' }).waitFor()
  await combinedPeek.getByText('When does kindergarten start?').waitFor()
  await combinedPeek.getByText(/About/).waitFor({ timeout: 10_000 })
  await shot(page, '05-combined-link-and-qa', 250)
  await page.keyboard.press('Escape')

  // Verify the link class upgraded to clink-both!
  await toddlerCard.locator('a.clink-both', { hasText: 'Starting kindergarten' }).waitFor()

  // Test Edit with AI + Undo on the new Starting kindergarten card.
  await page.getByRole('list', { name: 'Canvas elements' }).getByRole('button', { name: /Starting kindergarten/ }).click()
  await page.waitForTimeout(350)
  await kgCard.getByRole('button', { name: 'AI prompt for Starting kindergarten' }).click()
  const editPrompt = page.getByRole('dialog', { name: /Starting kindergarten/ })
  await editPrompt.waitFor()
  await editPrompt.getByRole('button', { name: 'Edit element' }).click()
  await editPrompt.getByRole('textbox', { name: 'Describe your edit' }).fill('Summarize transition at 36 months')
  await editPrompt.getByRole('button', { name: 'Apply AI edit' }).click()
  await kgCard.getByText('AI edit: Summarize transition at 36 months').waitFor({ timeout: 10_000 })
  await shot(page, '06-after-ai-edit', 250)

  // Undo restores previous content cleanly.
  await kgCard.getByRole('button', { name: 'Undo AI edit on Starting kindergarten' }).click()
  await page.waitForTimeout(250)
  assert.equal(await kgCard.getByText('AI edit: Summarize transition at 36 months').count(), 0)

  // 7. Verify restart persistence from the separate test folder.
  await page.waitForTimeout(400)
  const savedJson = JSON.parse(await readFile(join(data, 'boards', 'life-toddler-stage', 'board.json'), 'utf8'))
  const savedPac = savedJson.elements.find((e) => e.id === 'your-new-pacifier')
  assert.equal(`${savedPac.x}px`, afterStyle.left, 'dragged position persisted to board.json')
  await app.close()

  page = await launch()
  await page.locator('article[data-element-id="starting-kindergarten"]').waitFor({ timeout: 15_000 })
  const reloadedPac = await page.locator('article[data-element-id="your-new-pacifier"]').evaluate((el) => el.style.left)
  assert.equal(reloadedPac, afterStyle.left, 'dragged position survives app restart')
  assert.deepEqual(errors, [])

  console.log('Passed Electron Free Canvas E2E: seeded toddler chart, derived tags, free drag, manual edit, highlight+right-click link & AI Q&A/edit, peek+Jump, undo, and isolated storage persistence.')
} catch (err) {
  if (shots && app) {
    await (await app.firstWindow()).screenshot({ path: join(shots, 'zz-failure.png') }).catch(() => {})
  }
  throw err
} finally {
  if (app) await app.close()
  await rm(data, { recursive: true, force: true })
}
