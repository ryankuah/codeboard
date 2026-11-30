import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'
import { _electron } from 'playwright-core'

const data = await mkdtemp(join(tmpdir(), 'codeboard-desktop-'))
const shots = process.env.CODEBOARD_SHOTS
if (shots) await mkdir(shots, { recursive: true })

// In-memory fake agent runner stands in for codex / claude / antigravity so the E2E never spawns external CLIs.
const env = { ...process.env, CODEBOARD_DATA_DIR: data, CODEBOARD_AGENT: 'fake', CODEBOARD_AGENT_RUN_MS: '600' }
delete env.ELECTRON_RUN_AS_NODE
const errors = []
let app
async function launch(launchEnv = env) {
  app = await _electron.launch({ args: ['.'], env: launchEnv })
  const page = await app.firstWindow()
  page.on('pageerror', (e) => errors.push(e.message))
  return page
}
async function shot(page, name, settle = 0) {
  if (!shots) return
  if (settle) await page.waitForTimeout(settle)
  await page.screenshot({ path: join(shots, name + '.png') })
}
const settle = (page) => page.waitForTimeout(450)
const LONG = { timeout: 20_000 }

try {
  let page = await launch()


  const nav = () => page.getByRole('navigation', { name: 'Projects' })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const card = (name) => page.getByRole('article', { name, exact: true })
  const tree = (name) => nav().getByRole('button', { name, exact: true })
  const say = async (text) => {
    const input = page.getByRole('textbox', { name: /^Message / })
    await input.fill(text)
    await input.press('Enter')
  }
  // The canvas opens fitted to the window, where cards may show only their titles.
  const fullSize = async () => { await page.getByRole('article').first().waitFor(); await settle(page); await button('Zoom to 100%').click() }
  async function apply() {
    const btn = button('Apply changes')
    await btn.waitFor(LONG)
    await btn.click()
    await page.waitForFunction(() => {
      const p = JSON.parse(localStorage.getItem('codeboard.workspace.v1')).projects.find(p => p.feed.at(-1)?.applies)
      return p && p.feed.at(-1).text === 'Changes applied.' && p.feed.at(-1).pending === undefined
    }, undefined, LONG)
  }
  const create = async (name) => {
    await button('New tree in Sample life').click()
    await page.getByLabel('Tree name').fill(name)
    await button('Create tree').click()
    await card(name).waitFor()
  }

  await button('Create first tree').waitFor()
  assert.equal(await page.getByRole('article').count(), 0)
  assert.equal(await button('Choose folder').count(), 0)
  await nav().getByRole('button', { name: 'Project 1', exact: true }).dblclick()
  await page.getByLabel('Project name').fill('Sample life')
  await page.getByLabel('Project name').press('Enter')

  // Bottom-left connection & model controls, and adding a custom connection
  const connSelect = page.getByRole('combobox', { name: 'Connection' })
  const modelSelect = page.getByRole('combobox', { name: 'Model' })
  const connDialog = () => page.getByRole('dialog', { name: 'Connections' })
  assert.equal(await connSelect.count(), 0)
  await button('Add connection').click()
  await connDialog().getByRole('button', { name: 'Google Antigravity', exact: true }).click()
  assert.deepEqual((await page.evaluate(() => window.agent.call('detect'))).value.setups, [])
  await connDialog().getByRole('button', { name: 'Codex', exact: true }).click()
  await connDialog().getByRole('button', { name: 'Add connection' }).click()
  await connSelect.waitFor()
  await button('Manage connections').click()
  await connDialog().getByRole('button', { name: 'Claude Code', exact: true }).click()
  await connDialog().getByRole('button', { name: 'Add connection' }).click()
  await connDialog().waitFor({ state: 'hidden' })
  await modelSelect.selectOption('opus')
  await button('Manage connections').click()
  await connDialog().getByRole('button', { name: 'Google Antigravity', exact: true }).click()
  await connDialog().getByLabel('Label').fill('Antigravity Pro')
  await connDialog().getByLabel('Model').fill('gemini-3-pro')
  await connDialog().getByRole('button', { name: 'Add connection' }).click()
  await connDialog().waitFor({ state: 'hidden' })
  assert.deepEqual((await page.evaluate(() => window.agent.call('detect'))).value.setups, ['codex', 'claude', 'antigravity'])
  assert.equal(await modelSelect.inputValue(), 'gemini-3-pro')
  await connSelect.selectOption({ label: 'Codex' })

  await page.waitForFunction(() => JSON.parse(localStorage.getItem('codeboard.workspace.v1')).projects[0].live.planDir)
  assert.equal((await page.evaluate(() => window.agent.call('detect'))).value.lastConnection, null, 'no agent runs before you say something')
  const plansRoot = join(data, 'plans')
  const [projDir] = await readdir(plansRoot)
  const dir = join(plansRoot, projDir)
  assert.deepEqual(await readdir(dir), ['.git'])

  await create('Story lore')
  await button('Add child to Story lore').click()
  await say('Magic: Living things have magic.')
  await button('Add Magic').waitFor(LONG)
  assert.equal(await card('Magic').count(), 0)
  await button('Add Magic').click()
  await card('Magic').getByText('Preview · Add').waitFor()
  await button('Collapse planner').click()
  assert.equal(await card('Magic').count(), 0)
  await button('Open planner').click()
  await apply()
  await card('Magic').waitFor(LONG)
  await card('Magic').getByRole('button', { name: 'Magic', exact: true }).click()
  await button('Add child to Magic').click()
  await say('Healing: Healing only works on the living.')
  await apply()
  await card('Healing').getByText('Healing only works on the living.').waitFor(LONG)
  await button('Collapse Magic').click()
  assert.equal(await card('Healing').count(), 0)
  await button('Expand Magic').click()
  await card('Healing').waitFor()
  await shot(page, 'lore-tree')

  await create('Quests')
  await card('Healing').waitFor()
  assert.equal(await page.getByRole('heading', { name: 'Sample life' }).count(), 1)
  const review = () => page.getByRole('complementary', { name: 'Suggestions and conflicts' })
  const chat = () => page.getByRole('complementary', { name: 'Planner chat' })
  await say('The healer revives the dead king')
  await review().getByRole('status').getByText('Working…').waitFor()
  await say('Travel by river takes one day')
  await review().getByRole('status').getByText('Travel by river takes one day').waitFor()
  await say('How does healing work?')
  const travel = review().getByRole('region', { name: 'Travel by river takes one day' })
  await travel.getByRole('button', { name: 'Change Quests' }).waitFor(LONG)
  const conflict = () => page.getByRole('region', { name: 'Conflict with Healing' })
  await conflict().getByText(/Story lore limits healing/).waitFor(LONG)
  await chat().getByText('Healing can only be used on someone living.').waitFor(LONG)
  assert.deepEqual(await chat().getByRole('log').locator('p').allTextContents(), ['How does healing work?', 'Healing can only be used on someone living.'])
  assert.equal(await review().getByText('How does healing work?', { exact: true }).count(), 0)
  const workers = await page.evaluate(() => JSON.parse(localStorage.getItem('codeboard.workspace.v1')).projects[0].feed
    .filter(f => f.here === 'trees/quests' && f.worker).map(f => f.worker))
  assert.equal(new Set(workers).size, 3)
  await shot(page, 'planner-panels')
  await travel.getByRole('button', { name: 'Discard' }).click()
  const ruleFile = join(dir, 'trees/story-lore/magic/healing/README.md')
  assert.doesNotMatch(await readFile(ruleFile, 'utf8'), /exception/i)
  assert.ok(await button('Update proposal').isDisabled())
  await conflict().getByRole('button', { name: 'Healing', exact: true }).click()
  await card('Healing').getByRole('button', { name: 'Healing' }).and(page.locator('[aria-pressed=true]')).waitFor()
  await conflict().waitFor()
  await tree('Story lore').click()
  await conflict().waitFor()
  assert.equal(await chat().getByRole('textbox').getAttribute('aria-label'), 'Message Story lore')
  await page.keyboard.press('Escape')
  assert.equal(await chat().getByRole('textbox').getAttribute('aria-label'), 'Message Sample life')
  assert.equal(await page.getByRole('button', { name: /^Add child to/ }).count(), 0)
  await tree('Quests').click()
  await shot(page, 'cross-tree-conflict')
  await conflict().getByRole('button', { name: 'Make the king an exception' }).click()
  await page.reload()
  await fullSize()
  assert.equal(await button('Make the king an exception').getAttribute('aria-pressed'), 'true')
  await button('Update proposal').click()
  await button('Change Healing').waitFor(LONG)
  assert.doesNotMatch(await readFile(ruleFile, 'utf8'), /exception/i)
  await apply()
  await card('Quests').getByText('The healer revives the king as an exception.').waitFor(LONG)
  await tree('Story lore').click()
  await card('Healing').getByText('Exception: the healer can revive the king.').waitFor()
  await card('Healing').getByText('Healing only works on the living.').waitFor()
  assert.match(await readFile(ruleFile, 'utf8'), /Exception: the healer can revive the king/)
  await button('Collapse Magic').click()

  const model = await modelSelect.inputValue()
  await app.close()
  page = await launch()
  await fullSize()
  await button('Expand Magic').waitFor()
  await button('Expand Magic').click()
  await card('Healing').getByText('Exception: the healer can revive the king.').waitFor()
  assert.equal(await page.getByRole('combobox', { name: 'Model' }).inputValue(), model)
  await tree('Quests').click()
  await chat().getByText('How does healing work?', { exact: true }).waitFor()
  await review().getByText('Earlier activity').click()
  await review().getByRole('heading', { name: 'The healer revives the dead king' }).first().waitFor()
  await review().getByText('Make the king an exception', { exact: true }).waitFor()
  await review().getByText('Earlier activity').click()

  // External edits to an app-owned plan reload through the normal watcher.
  const questFile = join(dir, 'trees/quests/README.md')
  await writeFile(questFile, (await readFile(questFile, 'utf8')) + '- The quest ends at dawn.\n')
  await card('Quests').getByText('The quest ends at dawn.').waitFor(LONG)
  assert.equal(await button('Relationships').count(), 0)
  assert.equal(await button('Loose node').count(), 0)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(820, 620))
  await settle(page)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  const reviewBounds = await review().boundingBox()
  const chatBounds = await chat().boundingBox()
  const inputBounds = await chat().getByRole('textbox', { name: /^Message / }).boundingBox()
  assert.ok(reviewBounds.height > 0 && reviewBounds.y + reviewBounds.height <= chatBounds.y)
  assert.ok(inputBounds.y + inputBounds.height <= chatBounds.y + chatBounds.height)
  // Older detached cards rejoin the main tree at their existing folder paths.
  const editor = join(dir, 'trees/quests/event-editor')
  await mkdir(editor, { recursive: true })
  await writeFile(join(editor, 'README.md'), '---\nloose: true\n---\n# Event editor\n')
  const mainTree = page.getByRole('list', { name: 'Quests tree' })
  await mainTree.getByRole('button', { name: 'Event editor', exact: true }).click()
  await button('Add child to Event editor').click()
  await say('Draft: Autosaves on the local network')
  await button('Add Draft').waitFor(LONG)
  await writeFile(questFile, (await readFile(questFile, 'utf8')) + '- Preserve this concurrent edit.\n')
  await button('Apply changes').click()
  await button('Refresh proposal').waitFor(LONG)
  assert.equal(await mainTree.getByRole('article', { name: 'Draft' }).count(), 0)
  await button('Refresh proposal').click()
  await apply()
  assert.match(await readFile(questFile, 'utf8'), /Preserve this concurrent edit/)
  await mainTree.getByRole('article', { name: 'Draft' }).waitFor(LONG)
  await page.reload()
  await fullSize()
  await mainTree.getByRole('article', { name: 'Draft' }).waitFor()
  await button('New project').click()
  await button('Create first tree').waitFor()
  assert.equal(await page.getByRole('article').count(), 0)
  await tree('Quests').click()
  await card('Quests').getByText('The quest ends at dawn.').waitFor()
  await create('People')
  const people = join(dir, 'trees/people')
  const shared = '---\nshared: true\n---\n'
  for (const [path, content] of [
    ['hearts', shared + '# Hearts\n\nMeasures affinity.'],
    ['borrowing', shared + '# Borrowing\n\nThe lender sets the limit.'],
    ['borrowing/repayment', '# Repayment\n\nOutstanding loans enter the daily pool.'],
    ['friends/dating', '---\nsection: true\n---\n# Dating & marriage\n\nFriends can date.'],
    ['contacts', '# Contacts\n\n## Notes\n- ? Should contacts expire?'],
    ['contacts/visits', '---\nsection: true\n---\n# Visits\n\nVisits cost energy.\n\n## Relationships\n### applies to\n- [[trees/people/friends]]'], ['friends', '# Friends\n\nOutings cost energy.'],
    ['pets', '# Pets\n\n## Adds to [[trees/people/hearts]]\n\nMinimum of 3 hearts.\n\n## Excludes [[trees/people/borrowing]]\n\nPets cannot lend.'],
  ]) {
    await mkdir(join(people, path), { recursive: true })
    await writeFile(join(people, path, 'README.md'), content)
  }
  const filter = (name) => card('People').getByRole('button', { name: 'Filter by ' + name, exact: true })
  assert.equal(await page.getByText('Should contacts expire?').count(), 0)
  await button('Collapse People').click()
  const borrowing = card('People').getByRole('region', { name: 'Borrowing', exact: true })
  await borrowing.getByText('Outstanding loans enter the daily pool.').waitFor()
  assert.equal(await borrowing.getByRole('region').count(), 0)
  assert.equal(await button('Show all content').count(), 0)
  assert.equal(await card('Friends').count(), 0)
  await borrowing.getByText('The lender sets the limit.').click()
  assert.equal(await filter('Borrowing').getAttribute('aria-pressed'), 'true')
  await card('Friends').getByText('Friends can date.').waitFor()
  assert.equal(await card('Pets').count(), 0)
  await card('People').getByText('Measures affinity.').waitFor()
  const beforeZoom = await card('People').boundingBox()
  await button('Zoom out').click()
  assert.equal(await button('Zoom to 100%').innerText(), '80%')
  const afterZoom = await card('People').boundingBox()
  assert.ok(Math.abs(afterZoom.width / beforeZoom.width - 0.8) < 0.01)
  await button('Zoom in').click()
  assert.equal(await button('Zoom to 100%').innerText(), '100%')
  const pane = await page.locator('.tree-scroll').boundingBox()
  await page.mouse.move(pane.x + pane.width / 2, pane.y + pane.height / 2)
  await page.keyboard.down('Control')
  await page.mouse.wheel(0, -20)
  await page.keyboard.up('Control')
  await button('Zoom to 100%').filter({ hasText: '122%' }).waitFor({ timeout: 5000 })
  await button('Fit the canvas').click()
  assert.ok(parseInt(await button('Zoom to 100%').innerText()) <= 100)
  await button('Zoom to 100%').click()
  await card('Friends').getByText('Outings cost energy.').waitFor()
  assert.equal(await card('Pets').count(), 0)
  await filter('Hearts').click()
  await card('Pets').getByText('Minimum of 3 hearts.').waitFor()
  await card('Pets').getByText('Pets cannot lend.').waitFor()
  assert.equal(await card('Friends').count(), 1)
  await page.reload()
  await fullSize()
  await card('Pets').getByText('Minimum of 3 hearts.').waitFor()
  assert.equal(await filter('Borrowing').getAttribute('aria-pressed'), 'true')
  await filter('Borrowing').click()
  await filter('Hearts').click()
  await card('Contacts').getByRole('button', { name: 'Filter by Visits' }).click()
  // Connections appear for the selection only, in whichever tree they end.
  await page.locator('.treecard.connected', { has: button('Friends') }).getByTitle('Visits applies to').waitFor()
  assert.ok(await page.locator('.link-line').count() > 0)
  await mkdir(join(dir, 'trees/quests/loan'), { recursive: true })
  await writeFile(join(dir, 'trees/quests/loan/README.md'), '# Loan quest\n\n## Relationships\n### teaches\n- [[trees/people/borrowing]]\n')
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('.link-line').count(), 0)
  await card('Loan quest').getByRole('button', { name: 'Loan quest' }).click()
  await card('People').getByTitle('Loan quest teaches Borrowing').waitFor()
  assert.ok(await card('Magic').evaluate(e => e.classList.contains('faded')))
  assert.ok(!await card('Quests').evaluate(e => e.classList.contains('faded')))
  await shot(page, 'cross-tree-links')
  await page.getByRole('button', { name: 'Show everything connected to Loan quest' }).click()
  for (const name of ['People', 'Loan quest']) {
    const box = await card(name).boundingBox()
    const view = await page.locator('.tree-scroll').boundingBox()
    assert.ok(box.x >= view.x && box.x + box.width <= view.x + view.width, name + ' is on screen')
  }
  await button('Zoom to 100%').click()
  await button('Collapse People').click()
  assert.ok(await page.locator('.link-line').count() > 0, 'the rule on a folded root keeps its line')
  await button('Expand People').click()
  // Two proposals from the same snapshot both apply when they touch different nodes.
  await card('Healing').getByRole('button', { name: 'Healing' }).click()
  await button('Add child to Healing').click()
  await say('Potion: Heals slowly')
  await button('Add Potion').waitFor(LONG)
  await card('Pets').getByRole('button', { name: 'Pets', exact: true }).click()
  await button('Add child to Pets').click()
  await say('Cat: Sleeps all day')
  await button('Add Cat').waitFor(LONG)
  for (const name of ['Potion', 'Cat']) {
    const request = review().getByRole('region', { name: new RegExp('^' + name + ':') })
    await request.getByRole('button', { name: 'Apply changes' }).click()
    await card(name).waitFor(LONG)
    await request.waitFor({ state: 'hidden', ...LONG })
  }
  await button('Collapse planner').click()
  await card('Friends').getByRole('button', { name: 'Open Borrowing on People' }).click()
  await page.locator('[data-node="trees/people/borrowing"].selected').waitFor()
  assert.equal(await page.getByRole('complementary', { name: /^Relationships/ }).count(), 0)
  // Relaunch the real agent bridge against instrumented executables with a saved, unsent request.
  await page.evaluate(() => {
    const key = 'codeboard.workspace.v1'
    const ws = JSON.parse(localStorage.getItem(key))
    const project = ws.projects.find(p => p.id === ws.active)
    project.feed.push({ id: 'waiting-on-restart', role: 'lead', text: 'Working…', message: 'Pending idea', pending: Date.now(), at: Date.now(), tree: project.activeTree })
    localStorage.setItem(key, JSON.stringify(ws))
    localStorage.setItem('codeboard.planner.collapsed', 'false')
  })
  await app.close()
  app = undefined
  const bin = join(data, 'provider-stubs')
  const calls = join(data, 'provider-calls')
  await mkdir(bin)
  await writeFile(calls, '')
  for (const name of ['codex', 'claude', 'antigravity', 'agy', 'gemini']) {
    await writeFile(join(bin, name), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(calls)}, '${name}\\n')\n`, { mode: 0o755 })
  }
  page = await launch({ ...env, CODEBOARD_AGENT: 'live', PATH: bin + delimiter + env.PATH })
  await button('Resume planning').waitFor()
  await button('Manage connections').click()
  await connDialog().getByRole('button', { name: 'Google Antigravity', exact: true }).click()
  await page.waitForTimeout(2200) // Include two planner scheduler ticks.
  assert.equal(await readFile(calls, 'utf8'), '', 'startup and opening Connections must never launch a provider')
  assert.deepEqual(errors, [])
  console.log('Passed Electron tree flow, cross-tree conflict and scoped exception, provider controls, folder watch and restart persistence.')
} catch (e) {
  if (shots && app) await (await app.firstWindow()).screenshot({ path: join(shots, 'zz-failure.png') }).catch(() => {})
  throw e
} finally {
  if (app) await app.close()
  await rm(data, { recursive: true, force: true })
}
