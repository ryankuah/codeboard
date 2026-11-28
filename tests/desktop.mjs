import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron } from 'playwright-core'

const data = await mkdtemp(join(tmpdir(), 'codeboard-desktop-'))
const shots = process.env.CODEBOARD_SHOTS
if (shots) await mkdir(shots, { recursive: true })

// In-memory fake agent runner stands in for codex / claude / antigravity so the E2E never spawns external CLIs.
const env = { ...process.env, CODEBOARD_DATA_DIR: data, CODEBOARD_AGENT: 'fake', CODEBOARD_AGENT_RUN_MS: '600' }
delete env.ELECTRON_RUN_AS_NODE
const errors = []
let app
async function launch() {
  app = await _electron.launch({ args: ['.'], env })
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

  // ── 1. Welcome screen: Create a new planner + Folder picker + bottom-left Agent selector ──
  await page.getByRole('heading', { name: 'Create a new planner' }).waitFor()
  assert.equal(await page.locator('header.top').count(), 0, 'header is removed')
  assert.equal(await page.getByText('Local workspace').count(), 0, 'Local workspace replaced by connection panel')
  assert.equal(await page.getByText('Connected · T3 Code').count(), 0, 'T3 Code badge is removed')

  // Verify bottom-left connection & model controls and add a custom connection
  const connSelect = page.getByRole('combobox', { name: 'Connection' })
  const modelSelect = page.getByRole('combobox', { name: 'Model' })
  await connSelect.waitFor()
  await connSelect.selectOption({ label: 'Claude Code' })
  await modelSelect.selectOption('opus')
  await shot(page, 'c0-welcome', 300)

  // Open Connections modal, add a Google Antigravity connection, verify it becomes active
  await page.getByRole('button', { name: 'Manage connections' }).click()
  const connDialog = page.getByRole('dialog', { name: 'Connections' })
  await connDialog.waitFor()
  await connDialog.getByRole('button', { name: 'Google Antigravity', exact: true }).click()
  await connDialog.getByLabel('Label').fill('Antigravity Pro')
  await connDialog.getByLabel('Model').fill('gemini-3-pro')
  await shot(page, 'c0b-connections', 200)
  await connDialog.getByRole('button', { name: 'Add connection' }).click()
  await connDialog.getByRole('button', { name: 'Close' }).click()
  assert.equal(await modelSelect.inputValue(), 'gemini-3-pro')

  // Switch back to Codex for the flow, then choose folder & create planner
  await connSelect.selectOption({ label: 'Codex' })
  await page.getByRole('button', { name: 'Choose folder' }).click()
  await page.getByRole('button', { name: 'Clear folder' }).waitFor()
  assert.match(await page.getByRole('textbox', { name: 'Folder' }).inputValue(), /sample-shop$/)
  await page.getByLabel('Planner name').fill('Sample shop')
  await page.getByLabel('What are you planning?').fill('An online print shop with a browsing and checkout flow.')
  await page.getByRole('button', { name: 'Create planner' }).click()

  // ── 2. Guided setup ──
  const tree = page.getByRole('region', { name: 'Tree preview' })
  const useSplit = () => page.getByRole('button', { name: 'Use this split' }).click()
  const leaf = async (name) => {
    await page.getByRole('heading', { name: `How should ${name} split?` }).waitFor(LONG)
    await page.getByRole('button', { name: 'Keep as leaf' }).click()
  }
  await tree.getByText('Catalog', { exact: true }).waitFor(LONG)
  await tree.getByText('Browse the prints available in the shop.').waitFor()
  await shot(page, 'setup-first-split')

  await page.getByText('Discuss other ways to split').click()
  await page.getByLabel('What would you change?').fill('Could we group it by team ownership?')
  await page.getByRole('button', { name: 'Ask the agent' }).click()
  await page.getByRole('button', { name: /By ownership/ }).click()
  await tree.getByText('Storefront team').waitFor()
  assert.equal(await tree.getByText('Checkout', { exact: true }).count(), 0)
  await page.getByRole('button', { name: /Shopper journey/ }).click()
  await useSplit()
  await leaf('Catalog')

  await page.getByRole('heading', { name: 'How should Checkout split?' }).waitFor(LONG)
  await page.getByText('Edit child nodes').click()
  await page.getByLabel('Child nodes, one per line').fill('Cart\nPayment\nReceipts\nOrder lookup')
  await tree.getByRole('button', { name: 'Next branches' }).click()
  await tree.getByText('Order lookup', { exact: true }).waitFor()
  assert.equal(await tree.getByText('Cart', { exact: true }).count(), 0)
  await page.reload()
  await tree.getByRole('button', { name: 'Next branches' }).click()
  await tree.getByText('Order lookup', { exact: true }).waitFor()
  await page.getByText('Edit child nodes').click()
  await page.getByLabel('Child nodes, one per line').fill('Cart\nPayment\nReceipts')
  await useSplit()
  await leaf('Payments')
  await leaf('Cart')
  await leaf('Payment')
  await leaf('Receipts')

  await page.getByRole('heading', { name: 'Review your tree' }).waitFor()
  await tree.getByRole('button', { name: /Checkout/ }).click()
  await tree.getByText('Receipts', { exact: true }).waitFor()
  await tree.getByRole('button', { name: 'Sample shop' }).click()
  await page.getByRole('button', { name: 'Build this map' }).click()

  // ── 3. Clean canvas: no header, no breadcrumb, no right sidebar, minimal composer ──
  const canvas = page.getByRole('region', { name: 'Canvas' })
  const cnode = (name) => canvas.getByRole('button', { name, exact: true })
  const main = (name) => canvas.getByRole('group', { name, exact: true })
  const input = () => page.getByRole('textbox', { name: /^Message / })
  const say = async (text) => {
    await input().fill(text)
    await input().press('Enter')
    assert.equal(await input().inputValue(), '', 'composer clears immediately')
  }

  await cnode('Catalog').waitFor(LONG)
  await cnode('Checkout').waitFor()
  assert.equal(await page.locator('header').count(), 0, 'no top header')
  assert.equal(await canvas.locator('.cstrip').count(), 0, 'no top-left breadcrumb/attention strip')
  assert.equal(await page.getByRole('log', { name: 'Messages' }).count(), 0, 'no right conversation sidebar')
  assert.equal(await page.getByText('The lead checks it against the plan').count(), 0, 'no extra composer text')
  assert.equal(await canvas.getByRole('region', { name: 'Activity' }).count(), 0, 'activity hidden when idle')

  // Zoom only magnifies
  const checkout = main('Checkout')
  const card = () => checkout.evaluate((el) => ({ w: el.offsetWidth, h: el.offsetHeight, text: el.innerText }))
  const zoomLabel = canvas.getByRole('button', { name: 'Zoom to 100%' })
  const before = await card()
  const wheelZoom = async (deltaY, times) => {
    for (let n = 0; n < times; n++) {
      const b = await checkout.boundingBox()
      await canvas.locator('.cviewport').evaluate(
        (el, point) => el.dispatchEvent(new WheelEvent('wheel', { ...point, ctrlKey: true, bubbles: true, cancelable: true })),
        { clientX: b.x + b.width / 2, clientY: b.y + b.height / 2, deltaY },
      )
    }
  }
  await wheelZoom(-25, 6)
  assert.deepEqual(await card(), before)
  await wheelZoom(40, 12)
  assert.equal(await zoomLabel.innerText(), '25%')
  await zoomLabel.click()
  await settle(page)

  // Branch toggle
  await cnode('Checkout').click()
  await settle(page)
  await canvas.getByRole('button', { name: /^Show .+ of Checkout$/ }).click()
  await canvas.locator('[data-node="checkout/receipts"]').waitFor()
  await canvas.getByRole('button', { name: 'Fit the tree' }).click()
  await settle(page)
  await main('Checkout').locator('li.ti-open').getByText('Do guests need an account to pay?').waitFor()
  await shot(page, 'c1-mapped', 400)

  // ── 4. Switch global model in sidebar and send a message; verify it applies to the agent call ──
  await connSelect.selectOption({ label: 'Claude Code' })
  await modelSelect.selectOption('opus')
  await say('Add gift cards to checkout')
  await main('Checkout').getByText('The gift card balance shows before paying', { exact: true }).waitFor(LONG)
  const detected = await page.evaluate(() => window.agent.call('detect'))
  assert.equal(detected.value.lastConnection.provider, 'claude')
  assert.equal(detected.value.lastConnection.model, 'opus')
  await shot(page, 'c2-addition', 400)

  // ── 5. Break out details & live reload from README.md ──
  await say('Only allow one gift card per order')
  await main('Checkout').locator('li.ti-note').getByText('One gift card per order', { exact: true }).waitFor(LONG)
  await say('Break Checkout into smaller nodes where its details group naturally')
  await main('Gift cards').waitFor(LONG)

  const plansRoot = join(data, 'plans')
  const [projDir] = await readdir(plansRoot)
  const checkoutMd = join(plansRoot, projDir, 'checkout', 'README.md')
  const diskText = await readFile(checkoutMd, 'utf8')
  await writeFile(
    checkoutMd,
    diskText.replace('- Guests check out without signing in', '- Guests check out without signing in\n- Express shipping arrives in two days'),
  )
  await main('Checkout').getByText('Express shipping arrives in two days').waitFor(LONG)

  // ── 6. Conflict appears inline above the minimal chatbox and answers cleanly ──
  await say('Replace Stripe with PayPal')
  const conflictBar = page.getByRole('status', { name: 'Conflict question' })
  await conflictBar.getByText('Checkout pays through Stripe. Replace it with PayPal?').waitFor(LONG)
  await shot(page, 'c4-conflict', 300)
  await conflictBar.getByRole('button', { name: 'Switch to PayPal' }).click()
  await main('PayPal').waitFor(LONG)
  assert.equal(await conflictBar.count(), 0)

  // ── 7. Right-click a node to chat and review ──
  const activity = canvas.getByRole('region', { name: 'Activity' })
  if (await activity.getByRole('button', { name: 'Accept all' }).count()) await activity.getByRole('button', { name: 'Accept all' }).click()
  else if (await activity.getByRole('button', { name: /^Accept / }).count()) await activity.getByRole('button', { name: /^Accept / }).first().click()
  await activity.waitFor({ state: 'detached' })

  await main('Checkout').click({ button: 'right' })
  const chat = canvas.getByRole('dialog', { name: 'Chat about Checkout' })
  await chat.waitFor()
  await chat.getByRole('textbox', { name: 'Message about Checkout' }).fill('Should we let shoppers pick a currency?')
  await chat.getByRole('textbox', { name: 'Message about Checkout' }).press('Enter')
  await chat.getByText(/noted it as an open question on Checkout/).waitFor(LONG)
  await canvas.locator('[data-node="checkout"].tone-green').waitFor()
  await shot(page, 'c5a-ready', 300)
  await chat.getByRole('button', { name: 'Accept' }).click()
  await canvas.locator('[data-node="checkout"].tone-idle').waitFor()
  await page.keyboard.press('Escape')
  await chat.waitFor({ state: 'detached' })

  // ── 8. Right-click empty canvas for a new node ──
  await canvas.locator('.cviewport').evaluate((el) => {
    const r = el.getBoundingClientRect()
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.x + 40, clientY: r.y + 300 }))
  })
  const fresh = canvas.getByRole('dialog', { name: 'New node' })
  await fresh.getByRole('combobox', { name: 'Where it goes' }).selectOption({ label: 'Under Catalog' })
  await fresh.getByRole('textbox', { name: 'Describe the new node' }).fill('Wishlist: shoppers save prints for later')
  await fresh.getByRole('textbox', { name: 'Describe the new node' }).press('Enter')
  await fresh.waitFor({ state: 'detached' })
  await canvas.locator('[data-node="catalog/wishlist"].tone-green').waitFor(LONG)
  await main('Wishlist').getByText('shoppers save prints for later').waitFor()
  await shot(page, 'c5b-new-node', 300)
  await app.close()

  // ── 9. Persistence & second planner without a folder ──
  page = await launch()
  await page.getByRole('region', { name: 'Canvas' }).getByRole('button', { name: 'Checkout', exact: true }).waitFor()
  await page.getByRole('region', { name: 'Canvas' }).getByRole('button', { name: 'PayPal', exact: true }).waitFor()
  assert.equal(await page.getByRole('combobox', { name: 'Model' }).inputValue(), 'opus', 'active model persists across restart')

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(820, 620))
  await settle(page)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await shot(page, 'c6-compact', 300)

  await page.getByRole('button', { name: 'Create a new planner' }).click()
  const newModal = page.getByRole('dialog', { name: 'Create a new planner' })
  await newModal.getByLabel('What are you planning?').fill('A recipe organizer with a weekly meal calendar')
  await newModal.getByRole('button', { name: 'Create planner' }).click()
  await useSplit()
  await leaf('Recipes')
  await leaf('Meal calendar')
  await page.getByRole('button', { name: 'Build this map' }).click()
  await page.getByRole('region', { name: 'Canvas' }).getByRole('button', { name: /Meal calendar/ }).first().waitFor(LONG)

  assert.deepEqual(errors, [])
  console.log('Passed Electron flow: Create a new planner with folder picker, Codex/Claude Code/Antigravity bottom-left switcher + custom connection, clean headerless canvas, minimal composer, conflicts, node chat, persistence.')
} catch (e) {
  if (shots && app) await (await app.firstWindow()).screenshot({ path: join(shots, 'zz-failure.png') }).catch(() => {})
  throw e
} finally {
  if (app) await app.close()
  await rm(data, { recursive: true, force: true })
}
