import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { _electron } from 'playwright-core'

const data = await mkdtemp(join(tmpdir(), 'codeboard-canvas-desktop-'))
// A throwaway Git repo standing in for the Life project's code folder.
const repo = await mkdtemp(join(tmpdir(), 'codeboard-life-repo-'))
execFileSync('git', ['init', '-q', repo])
const repoBoards = join(repo, '.codeboard', 'boards')
const shots = process.env.CODEBOARD_SHOTS
if (shots) await mkdir(shots, { recursive: true })

const env = {
  ...process.env,
  CODEBOARD_DATA_DIR: data,
  CODEBOARD_AGENT: 'fake',
  CODEBOARD_AGENT_RUN_MS: '220',
  CODEBOARD_LIFE_CODEBASE: repo,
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

  // 1. Seeded Life project + Toddler Stage board loads cleanly in isolated storage with HTML bodies.
  const toddlerCard = page.locator('article[data-element-id="toddler-stage"]')
  await toddlerCard.waitFor({ timeout: 15_000 })
  const boardFiles = await readdir(join(repoBoards, 'life-toddler-stage'))
  assert.ok(boardFiles.includes('board.json'), 'board saved in the project folder at .codeboard/boards/<id>/board.json')
  assert.equal(execFileSync('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }), '', '.codeboard is ignored by Git')
  assert.equal(await page.getByLabel('Filter elements').count(), 0, 'Elements list remains removed from sidebar')

  // Verify Project -> Boards sidebar hierarchy ("Life" with "Toddler Stage" nested underneath).
  const projectsNav = page.getByRole('navigation', { name: 'Projects' })
  await projectsNav.getByRole('button', { name: 'Life', exact: true }).waitFor()
  const lifeBoards = projectsNav.getByRole('list', { name: 'Life boards' })
  const boardBtn = (name) => lifeBoards.locator('button.board-item', { hasText: name })
  await boardBtn('Toddler Stage').waitFor()

  // Chrome is trimmed: no legend, no "Canvas" pill, one "New card" button, no per-project folder icon.
  assert.equal(await page.locator('.canvas-legend').count(), 0, 'highlight legend removed')
  assert.equal(await page.locator('.brand-pill').count(), 0, 'Canvas pill removed from sidebar')
  const hud = page.getByRole('toolbar', { name: 'Canvas controls' })
  await hud.getByRole('button', { name: 'New card' }).waitFor()
  assert.equal(await hud.getByRole('button', { name: /^(Note|Chart)$/ }).count(), 0, 'Note/Chart buttons replaced by New card')
  assert.equal(await page.getByRole('button', { name: /Link codebase folder/ }).count(), 0, 'project folder icon removed')

  // Right-click a project for folder options.
  await projectsNav.getByRole('button', { name: 'Life', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: /Open folder/ }).waitFor()
  await page.getByRole('menuitem', { name: /Change folder/ }).waitFor()
  assert.equal(await page.getByRole('menuitem', { name: /Delete project/ }).count(), 0, 'cannot delete the only project')
  await page.keyboard.press('Escape')
  await page.getByRole('menuitem', { name: /Change folder/ }).waitFor({ state: 'detached' })

  // 2. Verify tags are HIDDEN by default and expand on click.
  const pacifierCard = page.locator('article[data-element-id="your-new-pacifier"]')
  await pacifierCard.waitFor()
  assert.equal(await pacifierCard.locator('.ccard-tags').count(), 0, 'tags are hidden by default')
  const tagToggle = pacifierCard.getByRole('button', { name: 'Toggle tags for Your new pacifier' })
  await tagToggle.click()
  await pacifierCard.locator('.derived-tag', { hasText: 'Toddler Event' }).waitFor()
  await pacifierCard.locator('.rel-chip', { hasText: 'Toddler Stage' }).waitFor()
  await pacifierCard.locator('.rel-chip', { hasText: 'Event' }).waitFor()
  await tagToggle.click()
  assert.equal(await pacifierCard.locator('.ccard-tags').count(), 0, 'tags collapse cleanly again')

  // Selecting a card highlights every connected card, color-coded by relationship.
  await pacifierCard.locator('.ccard-head').click()
  await toddlerCard.locator('.ccard-rel-badge', { hasText: 'part of' }).waitFor()
  assert.match(await toddlerCard.getAttribute('class'), /\brelated\b/)
  const eventCard = page.locator('article[data-element-id="event"]')
  await eventCard.locator('.ccard-rel-badge', { hasText: 'is a' }).waitFor()
  const [partColor, isAColor] = await Promise.all([
    toddlerCard.evaluate((el) => getComputedStyle(el).borderTopColor),
    eventCard.evaluate((el) => getComputedStyle(el).borderTopColor),
  ])
  assert.notEqual(partColor, isAColor, 'different relationships get different colors')
  assert.equal(await page.locator('article.related').count() >= 2, true)
  await page.mouse.click(5, 5)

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

  // 3. Movable link preview windows + hidden tags inside preview window.
  await blueLink.click()
  const pacWin = page.getByRole('dialog', { name: 'Preview of Your new pacifier' })
  await pacWin.waitFor()
  assert.equal(await pacWin.locator('.peek-tags').count(), 0, 'preview window tags are also hidden until expanded')
  await pacWin.getByRole('button', { name: 'Toggle tags for Your new pacifier in preview' }).click()
  await pacWin.getByText('Toddler Event').waitFor()
  await pacWin.getByText('The duck one').waitFor()

  // Drag window header to move it freely.
  const winBefore = await pacWin.boundingBox()
  const dragBar = await pacWin.locator('.peek-drag-bar').boundingBox()
  await page.mouse.move(dragBar.x + 90, dragBar.y + 16)
  await page.mouse.down()
  await page.mouse.move(dragBar.x + 250, dragBar.y + 110, { steps: 6 })
  await page.mouse.up()
  await page.waitForTimeout(100)
  const winAfter = await pacWin.boundingBox()
  assert.ok(winAfter.x - winBefore.x > 100, 'dragging preview window header moves window')

  await blankieLink.click()
  const blankieWin = page.getByRole('dialog', { name: 'Preview of Choose a blankie' })
  await blankieWin.waitFor()
  await blankieWin.getByRole('button', { name: 'Close preview' }).click()
  await blankieWin.waitFor({ state: 'detached' })
  await pacWin.getByRole('button', { name: 'Close preview' }).click()
  await pacWin.waitFor({ state: 'detached' })

  // 4. Direct in-place HTML editing (double-click table cell & text — NO raw Markdown textarea!).
  const tableCell = toddlerCard.locator('tbody tr').first().locator('td').nth(2)
  await tableCell.dblclick()
  const richEditor = toddlerCard.locator('.rich-editor-content')
  await richEditor.waitFor()
  assert.equal(await toddlerCard.locator('textarea.ccard-textarea').count(), 0, 'no raw Markdown textarea when editing')
  // Table contextual toolbar appears when cursor is in a table cell.
  await toddlerCard.getByRole('toolbar', { name: 'Table controls' }).waitFor()
  await page.keyboard.type(' [Direct table edit]')
  await toddlerCard.getByRole('button', { name: 'Done editing Toddler Stage' }).click()
  await toddlerCard.getByText('[Direct table edit]').waitFor()
  await shot(page, '01-direct-table-edit', 200)

  // 5. Add fake AI connection, test docked bottom AI bar on selected card + expandable prompt history + Live HTML widget!
  await page.getByRole('button', { name: 'Add connection' }).click()
  const connDialog = page.getByRole('dialog', { name: 'Connections' })
  await connDialog.getByRole('button', { name: 'Add connection' }).click()
  await connDialog.waitFor({ state: 'hidden' })

  // Select Toddler Stage -> bottom AI input bar appears docked at bottom of card.
  await toddlerCard.locator('.ccard-head').click()
  const dockInput = toddlerCard.getByRole('textbox', { name: 'AI prompt bar for Toddler Stage' })
  await dockInput.waitFor()
  await dockInput.fill('Add a live api widget for toddler stats')
  await dockInput.press('Enter')

  // Live HTML widget renders inside the card in a sandboxed iframe!
  const widgetBox = toddlerCard.locator('.live-widget-box')
  await widgetBox.waitFor({ timeout: 10_000 })
  assert.equal(await widgetBox.locator('iframe.live-widget-frame').count(), 1, 'live HTML widget renders inside iframe')

  // Expand prompt history on the docked AI bar and verify previous prompt + summary appear.
  const histToggle = toddlerCard.getByRole('button', { name: 'Toggle prompt history for Toddler Stage' })
  await histToggle.waitFor()
  await histToggle.click()
  await toddlerCard.getByText('Add a live api widget for toddler stats').waitFor()
  await toddlerCard.getByText('Added live HTML API widget').waitFor()
  await shot(page, '02-ai-dock-history-and-widget', 250)

  // A question in the same bar is answered in the history instead of editing the card.
  await toddlerCard.locator('.ai-writing').waitFor({ state: 'detached', timeout: 10_000 })
  const bodyBeforeQuestion = await toddlerCard.locator('.rich-body').first().innerHTML()
  await dockInput.fill('What is this stage about?')
  await dockInput.press('Enter')
  await toddlerCard.locator('.prompt-hist-answer', { hasText: 'Answer: What is this stage about?' }).waitFor({ timeout: 10_000 })
  assert.equal(
    await toddlerCard.locator('.rich-body').first().innerHTML(),
    bodyBeforeQuestion,
    'answering a question leaves the card body untouched',
  )

  // 6. Double-click empty canvas -> spawns new selected card with bottom AI bar focused -> ask "give me a list of all events".
  await page.getByRole('button', { name: 'New board in Life' }).click({ force: true })
  const boardRename = projectsNav.getByRole('textbox', { name: 'Board name' })
  await boardRename.waitFor()
  await boardRename.fill('Playground')
  await boardRename.press('Enter')
  await page.waitForTimeout(200)

  const canvasBox = await page.locator('.free-canvas').boundingBox()
  await page.mouse.dblclick(canvasBox.x + 640, canvasBox.y + 340)
  const newCard = page.locator('article[data-element-id="new-card"]')
  await newCard.waitFor()
  const newDockInput = newCard.getByRole('textbox', { name: 'AI prompt bar for New Card' })
  await newDockInput.waitFor()
  await newDockInput.fill('Build a live api dashboard widget')
  await newDockInput.press('Enter')
  await newCard.locator('.live-widget-box').waitFor({ timeout: 10_000 })

  // 7. Delete button archives the card (not hard-deleted) -> Archive drawer restores it!
  await newCard.getByRole('button', { name: 'Archive New Card' }).click()
  await newCard.waitFor({ state: 'detached' })
  const archiveBtn = page.getByRole('button', { name: /Archived cards \(1\)/ })
  await archiveBtn.waitFor()
  await archiveBtn.click()
  const archiveDialog = page.getByRole('dialog', { name: 'Archived cards' })
  await archiveDialog.waitFor()
  await archiveDialog.getByRole('button', { name: 'Restore New Card' }).click()
  await newCard.waitFor()
  await shot(page, '03-restored-from-archive', 200)

  // Empty cards are deleted outright instead of filling the archive.
  const cardCount = await page.locator('article.canvas-card').count()
  await page.mouse.dblclick(canvasBox.x + 220, canvasBox.y + 560)
  await page.waitForFunction((n) => document.querySelectorAll('article.canvas-card').length === n + 1, cardCount)
  const emptyCard = page.locator('article.canvas-card').last()
  await emptyCard.getByRole('button', { name: /^Archive New Card/ }).click()
  await page.waitForFunction((n) => document.querySelectorAll('article.canvas-card').length === n, cardCount)
  assert.equal(await page.getByRole('button', { name: /Archived cards/ }).count(), 0, 'empty card was not archived')

  // A second project can be deleted from its right-click menu.
  await page.getByRole('button', { name: 'New project' }).click()
  const projRename = projectsNav.getByRole('textbox', { name: 'Project name' })
  await projRename.waitFor()
  await projRename.fill('Scratch')
  await projRename.press('Enter')
  const scratchBtn = projectsNav.getByRole('button', { name: 'Scratch', exact: true })
  await scratchBtn.click({ button: 'right' })
  await page.getByRole('menuitem', { name: /Set folder/ }).waitFor()
  assert.equal(await page.getByRole('menuitem', { name: /Open folder/ }).count(), 0, 'no Open folder until one is set')
  page.once('dialog', (d) => void d.accept())
  await page.getByRole('menuitem', { name: /Delete project/ }).click()
  await scratchBtn.waitFor({ state: 'detached' })
  await projectsNav.getByRole('button', { name: 'Life', exact: true }).waitFor()

  // 8. Switch back to Toddler Stage, verify highlight -> Link to element & Q&A still work on HTML bodies,
  //    and verify drag + edit persistence across restart.
  await boardBtn('Toddler Stage').click()
  await toddlerCard.waitFor()

  const firstPara = toddlerCard.locator('.rich-body > p').first()
  await firstPara.evaluate((el) => {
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
  const pBox = await firstPara.boundingBox()
  await page.mouse.click(pBox.x + 220, pBox.y + 12, { button: 'right' })
  await page.getByRole('menuitem', { name: /Develop into new card/ }).click()
  const kgCard = page.locator('article[data-element-id="starting-kindergarten"]')
  await kgCard.waitFor({ timeout: 10_000 })
  await kgCard.getByText(/AI edit: Develop a detailed/).waitFor({ timeout: 10_000 })
  // Check hidden tag toggle on the auto-linked new card -> reveals "Toddler" derived tag!
  await kgCard.getByRole('button', { name: 'Toggle tags for Starting kindergarten' }).click()
  await kgCard.locator('.derived-tag', { hasText: 'Toddler' }).waitFor()

  // Verify persistence across app restart.
  await page.waitForTimeout(450)
  const savedJson = JSON.parse(await readFile(join(repoBoards, 'life-toddler-stage', 'board.json'), 'utf8'))
  const savedToddler = savedJson.elements.find((e) => e.id === 'toddler-stage')
  assert.ok(savedToddler.body.includes('[Direct table edit]'), 'direct table edit persisted as HTML')
  assert.ok(savedToddler.promptHistory?.length >= 1, 'card prompt history persisted to board.json')
  await app.close()

  page = await launch()
  await page.locator('article[data-element-id="toddler-stage"]').getByText('[Direct table edit]').waitFor({ timeout: 15_000 })
  await page.locator('article[data-element-id="starting-kindergarten"]').waitFor({ timeout: 15_000 })
  assert.deepEqual(errors, [])

  console.log('Passed Electron Free Canvas E2E: direct HTML/table editing, hidden-until-expanded tags, docked AI bar + expandable prompt history, question vs edit routing, live HTML/API widget, develop-into-card auto-linking, archive/restore, empty-card deletion, project context menu, and restart persistence.')
} catch (err) {
  if (shots && app) {
    await (await app.firstWindow()).screenshot({ path: join(shots, 'zz-failure.png') }).catch(() => {})
  }
  throw err
} finally {
  if (app) await app.close()
  await rm(data, { recursive: true, force: true })
  await rm(repo, { recursive: true, force: true })
}
