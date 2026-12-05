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

  // 1. Seeded Life project + Toddler Stage board loads automatically in isolated storage,
  //    and the old Elements list is removed from the left sidebar.
  const toddlerCard = page.locator('article[data-element-id="toddler-stage"]')
  await toddlerCard.waitFor({ timeout: 15_000 })
  const boardFiles = await readdir(join(data, 'boards', 'life-toddler-stage'))
  assert.ok(boardFiles.includes('board.json'), 'board saved to isolated boards/<id>/board.json')
  assert.equal(await page.getByLabel('Filter elements').count(), 0, 'Elements search list is removed from sidebar')
  assert.equal(await page.getByRole('list', { name: 'Canvas elements' }).count(), 0, 'Elements list is removed')

  // Verify Project -> Boards sidebar hierarchy ("Life" with "Toddler Stage" nested underneath).
  const projectsNav = page.getByRole('navigation', { name: 'Projects' })
  await projectsNav.getByRole('button', { name: 'Life', exact: true }).waitFor()
  const lifeBoards = projectsNav.getByRole('list', { name: 'Life boards' })
  const boardBtn = (name) => lifeBoards.locator('button.board-item', { hasText: name })
  await boardBtn('Toddler Stage').waitFor()

  // Add a second board under Life, then switch back to Toddler Stage.
  await projectsNav.getByRole('button', { name: 'New board in Life' }).click({ force: true })
  const boardRename = projectsNav.getByRole('textbox', { name: 'Board name' })
  await boardRename.waitFor()
  await boardRename.fill('Kindergarten')
  await boardRename.press('Enter')
  await boardBtn('Kindergarten').waitFor()
  await boardBtn('Toddler Stage').click()
  await toddlerCard.waitFor()

  // Verify Toddler Event derived tagging on event detail nodes.
  const pacifierCard = page.locator('article[data-element-id="your-new-pacifier"]')
  await pacifierCard.locator('.derived-tag', { hasText: 'Toddler Event' }).waitFor()
  await pacifierCard.locator('.rel-chip', { hasText: 'Toddler Stage' }).waitFor()
  await pacifierCard.locator('.rel-chip', { hasText: 'Event' }).waitFor()

  // Verify blue element links vs purple AI question highlights have distinct visual styles.
  const blueLink = toddlerCard.locator('a.clink-element', { hasText: 'Your new pacifier' }).first()
  const blankieLink = toddlerCard.locator('a.clink-element', { hasText: 'Choose a blankie' }).first()
  const purpleQa = toddlerCard.locator('a.clink-question', { hasText: '2×2 picture-choice grid' }).first()
  await blueLink.waitFor()
  await purpleQa.waitFor()
  const [blueColor, purpleColor] = await Promise.all([
    blueLink.evaluate((el) => getComputedStyle(el).color),
    purpleQa.evaluate((el) => getComputedStyle(el).color),
  ])
  assert.notEqual(blueColor, purpleColor, 'element links and AI question highlights use distinct colors')
  await shot(page, '01-sidebar-projects-and-board', 350)

  // 2. Clicking a blue hyperlink opens a movable, closable window that stays open when clicking elsewhere.
  await blueLink.click()
  const pacWin = page.getByRole('dialog', { name: 'Preview of Your new pacifier' })
  await pacWin.waitFor()
  await pacWin.getByText('Toddler Event').waitFor()
  await pacWin.getByText('The duck one').waitFor()

  // Clicking empty canvas does NOT dismiss the open window.
  const canvasBox = await page.locator('.free-canvas').boundingBox()
  await page.mouse.click(canvasBox.x + 20, canvasBox.y + 20)
  await page.waitForTimeout(150)
  assert.equal(await pacWin.count(), 1, 'open link window stays open on outside click')

  // Dragging the window header moves the window freely.
  const winBefore = await pacWin.boundingBox()
  const dragBar = await pacWin.locator('.peek-drag-bar').boundingBox()
  await page.mouse.move(dragBar.x + 90, dragBar.y + 16)
  await page.mouse.down()
  await page.mouse.move(dragBar.x + 270, dragBar.y + 130, { steps: 8 })
  await page.mouse.up()
  await page.waitForTimeout(120)
  const winAfter = await pacWin.boundingBox()
  assert.ok(winAfter.x - winBefore.x > 120, 'dragging window header moves window horizontally')
  assert.ok(winAfter.y - winBefore.y > 70, 'dragging window header moves window vertically')

  // Clicking a second link opens a second movable window alongside the first.
  await blankieLink.click()
  const blankieWin = page.getByRole('dialog', { name: 'Preview of Choose a blankie' })
  await blankieWin.waitFor()
  assert.equal(await pacWin.count(), 1, 'first window remains open while second window opens')
  await shot(page, '02-movable-link-windows', 250)

  // Close the second window with its close button; first window stays open.
  await blankieWin.getByRole('button', { name: 'Close preview' }).click()
  await blankieWin.waitFor({ state: 'detached' })
  assert.equal(await pacWin.count(), 1, 'closing one window leaves the other open')

  // Clicking Jump on the open window moves the viewport to the target element and closes that window.
  const worldBefore = await page.locator('.canvas-world').evaluate((el) => el.style.transform)
  await pacWin.getByRole('button', { name: 'Jump' }).click()
  await pacWin.waitFor({ state: 'detached' })
  await page.waitForTimeout(360)
  const worldAfter = await page.locator('.canvas-world').evaluate((el) => el.style.transform)
  assert.notEqual(worldBefore, worldAfter, 'Jump moves the viewport')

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

  // 4. Jump back to Toddler Stage (via Fit all + clicking its purple Q&A highlight) -> movable Q&A window.
  await page.getByRole('button', { name: 'Fit all elements' }).click()
  await page.waitForTimeout(350)
  await page.getByRole('button', { name: 'Zoom to 100%' }).click()
  await page.waitForTimeout(150)
  // Reload board view smoothly by clicking Kindergarten -> Toddler Stage so initial viewport shows top of Toddler Stage.
  await boardBtn('Kindergarten').click()
  await boardBtn('Toddler Stage').click()
  await toddlerCard.waitFor()
  await page.waitForTimeout(200)
  // Pan back to top-left of Toddler Stage via Jump on a chip from Your new pacifier? Better: simply fit/pan or click purpleQa directly!
  await purpleQa.click()
  const qaWin = page.getByRole('dialog', { name: /AI Q&A/ })
  await qaWin.waitFor()
  await qaWin.getByText('Five toddler item-selection events').waitFor()
  const qaBefore = await qaWin.boundingBox()
  const qaBar = await qaWin.locator('.peek-drag-bar').boundingBox()
  await page.mouse.move(qaBar.x + 80, qaBar.y + 15)
  await page.mouse.down()
  await page.mouse.move(qaBar.x + 180, qaBar.y + 75, { steps: 6 })
  await page.mouse.up()
  await page.waitForTimeout(100)
  const qaAfter = await qaWin.boundingBox()
  assert.ok(qaAfter.x - qaBefore.x > 60, 'Q&A window can also be moved freely')
  await shot(page, '03-moved-qa-window', 200)
  await qaWin.getByRole('button', { name: 'Close Q&A' }).click()
  await qaWin.waitFor({ state: 'detached' })

  // 5. Manual editing + Highlight & Right-click -> Link to element with relationship.
  await page.getByRole('button', { name: 'Edit Toddler Stage' }).click()
  const editor = toddlerCard.getByRole('textbox', { name: 'Markdown content of Toddler Stage' })
  await editor.waitFor()
  const originalBody = await editor.inputValue()
  await editor.fill('Custom note: Starting kindergarten marks age 3.\n\n' + originalBody)
  await page.getByRole('button', { name: 'Done editing Toddler Stage' }).click()
  await toddlerCard.getByText('Starting kindergarten marks age 3.').waitFor()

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
  await page.getByRole('menuitem', { name: /Link to element/ }).click()
  const linkDialog = page.getByRole('dialog', { name: 'Link to element' })
  await linkDialog.waitFor()
  await linkDialog.getByRole('button', { name: 'part of', exact: true }).click()
  await linkDialog.getByRole('button', { name: /Create “Starting kindergarten” & link/ }).click()
  await linkDialog.waitFor({ state: 'detached' })

  const kgCard = page.locator('article[data-element-id="starting-kindergarten"]')
  await kgCard.waitFor()
  await kgCard.locator('.derived-tag', { hasText: 'Toddler' }).waitFor()
  const kgLink = toddlerCard.locator('a.clink-element', { hasText: 'Starting kindergarten' })
  await kgLink.waitFor()

  // 6. Add fake AI connection, ask AI on existing blue link -> combined link + Q&A window, then Jump + AI Edit + Undo.
  await page.getByRole('button', { name: 'Add connection' }).click()
  const connDialog = page.getByRole('dialog', { name: 'Connections' })
  await connDialog.getByRole('button', { name: 'Add connection' }).click()
  await connDialog.waitFor({ state: 'hidden' })

  await kgLink.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Ask AI about this…' }).click()
  const aiDialog = page.getByRole('dialog', { name: /Ask AI about Toddler Stage/ })
  await aiDialog.waitFor()
  await aiDialog.getByRole('textbox', { name: 'Ask a question' }).fill('When does kindergarten start?')
  await aiDialog.getByRole('button', { name: 'Ask AI' }).click()
  await aiDialog.waitFor({ state: 'detached' })

  const combinedWin = page.getByRole('dialog', { name: 'Preview of Starting kindergarten' })
  await combinedWin.waitFor()
  await combinedWin.getByText(/About/).waitFor({ timeout: 10_000 })
  await toddlerCard.locator('a.clink-both', { hasText: 'Starting kindergarten' }).waitFor()

  // Jump straight to Starting kindergarten from the combined window, then Edit with AI + Undo.
  await combinedWin.getByRole('button', { name: 'Jump' }).click()
  await combinedWin.waitFor({ state: 'detached' })
  await page.waitForTimeout(360)

  await kgCard.getByRole('button', { name: 'AI prompt for Starting kindergarten' }).click()
  const editPrompt = page.getByRole('dialog', { name: /Starting kindergarten/ })
  await editPrompt.waitFor()
  await editPrompt.getByRole('button', { name: 'Edit element' }).click()
  await editPrompt.getByRole('textbox', { name: 'Describe your edit' }).fill('Summarize transition at 36 months')
  await editPrompt.getByRole('button', { name: 'Apply AI edit' }).click()
  await kgCard.getByText('AI edit: Summarize transition at 36 months').waitFor({ timeout: 10_000 })

  await kgCard.getByRole('button', { name: 'Undo AI edit on Starting kindergarten' }).click()
  await page.waitForTimeout(250)
  assert.equal(await kgCard.getByText('AI edit: Summarize transition at 36 months').count(), 0)

  // 7. Verify restart persistence of projects, nested boards, and dragged element coordinates.
  await page.waitForTimeout(400)
  const savedJson = JSON.parse(await readFile(join(data, 'boards', 'life-toddler-stage', 'board.json'), 'utf8'))
  const savedPac = savedJson.elements.find((e) => e.id === 'your-new-pacifier')
  assert.equal(`${savedPac.x}px`, afterStyle.left, 'dragged position persisted to board.json')
  await app.close()

  page = await launch()
  await page.getByRole('list', { name: 'Life boards' }).locator('button.board-item', { hasText: 'Kindergarten' }).waitFor({ timeout: 15_000 })
  await page.locator('article[data-element-id="starting-kindergarten"]').waitFor({ timeout: 15_000 })
  const reloadedPac = await page.locator('article[data-element-id="your-new-pacifier"]').evaluate((el) => el.style.left)
  assert.equal(reloadedPac, afterStyle.left, 'dragged position survives app restart')
  assert.deepEqual(errors, [])

  console.log('Passed Electron Free Canvas E2E: Project->Boards sidebar, movable/closable link & Q&A windows, multi-window stacking, Jump, free drag, linking, AI Q&A/edit + undo, and restart persistence.')
} catch (err) {
  if (shots && app) {
    await (await app.firstWindow()).screenshot({ path: join(shots, 'zz-failure.png') }).catch(() => {})
  }
  throw err
} finally {
  if (app) await app.close()
  await rm(data, { recursive: true, force: true })
}
