// Deterministic UI review screenshot harness for Codeboard.
// Usage: node scripts/ui-review/capture.mjs <output-dir>
// Assumes `npm run build` has already run.
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { agentMsg, cleanup, fileCard, helpers, launch, root, seedProject, threadCard, userMsg, widgetCard } from '../demo/lib.mjs'

const require = createRequire(import.meta.url)
const { DEPLOY_WIDGET } = require('../demo/fixtures/widgets.cjs')

const outDir = resolve(process.argv[2] || join(root, '.ui-review', 'current'))
mkdirSync(outDir, { recursive: true })

const ARCH_DOC = `# Pricing & Billing Architecture

We separate plan configuration from UI toggles so both web checkout and usage meters share one source of truth.

## Key decisions

- **Single plan catalog** in \`src/plans.ts\` with monthly and annual cents.
- **Optimistic toggle state** persisted per session with zero layout shift.
- **Server-side verification** before creating Stripe checkout sessions.

| Tier | Monthly | Annual | Seat limit |
| --- | --- | --- | --- |
| Starter | $24 | $19/mo | 5 |
| Team | $68 | $54/mo | 25 |
| Scale | $180 | $144/mo | Unlimited |
`

const PRICING_TSX = `import { useState } from 'react'
import { plans, type BillingCycle } from './plans'

export function PricingSection() {
  const [cycle, setCycle] = useState<BillingCycle>('annual')

  return (
    <section className="pricing-grid" aria-label="Plans">
      <header className="pricing-head">
        <h2>Simple, predictable pricing</h2>
        <BillingToggle value={cycle} onChange={setCycle} savings="Save 20%" />
      </header>
      <div className="plan-cards">
        {plans.map((plan) => (
          <PlanCard
            key={plan.id}
            plan={plan}
            price={cycle === 'annual' ? plan.annualMonthly : plan.monthly}
            highlighted={plan.id === 'team'}
          />
        ))}
      </div>
    </section>
  )
}
`

const PATCH = `@@ -4,7 +4,9 @@ export function PricingSection() {
-  const price = plan.monthly
+  const [cycle, setCycle] = useState<BillingCycle>('annual')
+  const price = cycle === 'annual' ? plan.annualMonthly : plan.monthly
   return (
     <section className="pricing-grid">
+      <BillingToggle value={cycle} onChange={setCycle} savings="Save 20%" />
       <PlanCard plan={plan} price={price} />`

const mainThread = threadCard({
  id: 't-pricing',
  title: 'Annual billing toggle',
  x: 0,
  y: 0,
  w: 500,
  h: 530,
  sidebarOpen: false,
  activeChildId: 't-fork-slider',
  messages: [
    userMsg('Add an annual billing toggle to the pricing page and verify tests pass.'),
    agentMsg(
      'Added a **Billed yearly** toggle to `PricingSection` with live monthly equivalent pricing.\n\n- Pulls annual amounts from `src/plans.ts` (`save 20%` badge beside the toggle).\n- Preserves keyboard focus and `aria-pressed` semantics.\n- All 14 pricing unit tests pass.',
      {
        items: [
          {
            id: 'tr-1',
            kind: 'reasoning',
            text: 'Plan prices come from src/plans.ts. PricingSection currently reads plan.monthly directly, so I need cycle state and a derived price.',
          },
          { id: 'tr-2', kind: 'tool', category: 'read', name: 'Read', title: 'Read src/pricing.tsx', output: '56 lines read from src/pricing.tsx', status: 'completed' },
          {
            id: 'tr-3',
            kind: 'tool',
            category: 'search',
            name: 'Grep',
            title: 'Search "annual" in src/',
            output: 'src/plans.ts:8  annualMonthly: 19',
            status: 'completed',
          },
          { id: 'tr-4', kind: 'fileChange', path: 'src/pricing.tsx', operation: 'edit', patch: PATCH, additions: 3, deletions: 1, status: 'completed' },
          {
            id: 'tr-5',
            kind: 'tool',
            category: 'command',
            name: 'Bash',
            title: 'npm test',
            output: '✓ 14 tests passed (312ms)',
            exitCode: 0,
            status: 'completed',
          },
        ],
      },
    ),
  ],
})

const forkThread = threadCard({
  id: 't-fork-slider',
  title: 'Toggle vs. slider?',
  parentId: 't-pricing',
  x: 520,
  y: 0,
  w: 410,
  props: {
    forkOf: { threadId: 't-pricing', messageIndex: 1 },
    messages: [
      userMsg('Would a slider read better than a toggle here?'),
      agentMsg(
        'A slider implies a continuous range, whereas billing cycle is a binary choice. Keep the **segmented toggle** and display the **Save 20%** pill right beside Annual so the incentive is unmistakable.',
      ),
    ],
  },
})

const archDoc = fileCard({
  id: 'f-arch',
  kind: 'doc',
  title: 'architecture',
  file: 'docs/architecture.md',
  x: 960,
  y: 0,
  w: 470,
  h: 420,
})

const codeFile = fileCard({
  id: 'f-pricing',
  kind: 'code',
  title: 'pricing',
  file: 'src/pricing.tsx',
  x: 960,
  y: 450,
  w: 470,
  h: 340,
})

const deployWidget = widgetCard({
  id: 'el-deploy',
  title: 'Deploy status',
  html: DEPLOY_WIDGET,
  x: 0,
  y: 560,
  w: 500,
  h: 190,
})

async function hideTempPaths(page) {
  await page.addStyleTag({ content: '.crumb-path { display: none !important; }' })
}

async function shot(page, name) {
  await page.waitForTimeout(300)
  const file = join(outDir, name)
  await page.screenshot({ path: file })
  console.log('Captured', file)
}

// 1. Empty / Welcome board capture (fresh project with no cards)
{
  const ws = seedProject({ name: 'Starter App', files: { 'README.md': '# Starter App\n' }, cards: [] })
  ws.name = 'Starter App'
  const { app, page } = await launch(ws, { size: { width: 1440, height: 900 } })
  try {
    await hideTempPaths(page)
    await page.waitForTimeout(400)
    await shot(page, '01-empty-welcome.png')
  } finally {
    await app.close()
    cleanup(ws)
  }
}

// 2. Populated board, active thread + fork, focused card, overlays, settings modal, narrow viewport
{
  const ws = seedProject({
    name: 'Orbit',
    files: {
      'docs/architecture.md': ARCH_DOC,
      'src/pricing.tsx': PRICING_TSX,
      'src/plans.ts': 'export type BillingCycle = "monthly" | "annual"\nexport const plans = []\n',
    },
    cards: [mainThread, forkThread, archDoc, codeFile, deployWidget],
  })
  ws.name = 'Orbit'
  // Add a second project in the sidebar with its own folder so it shows a distinct inactive project.
  const now = Date.now()
  const dsRepo = join(ws.work, 'design-system')
  mkdirSync(dsRepo, { recursive: true })
  writeFileSync(
    join(ws.data, 'canvas-projects.json'),
    JSON.stringify(
      [
        { id: ws.projectId, name: 'Orbit', codebasePath: ws.repo, createdAt: now - 3600_000, updatedAt: now },
        { id: 'design-system', name: 'Design System', codebasePath: dsRepo, createdAt: now - 7200_000, updatedAt: now - 1800_000 },
      ],
      null,
      2,
    ),
  )

  const { app, page } = await launch(ws, { size: { width: 1440, height: 900 } })
  const h = helpers(page)
  try {
    await hideTempPaths(page)
    await h.wait(700)

    // Dense populated board (1440x900) — all 4 distinct card types clearly visible
    await h.cam.fit(['t-pricing', 'f-arch', 'f-pricing', 'el-deploy'], { padding: 36, top: 32 })
    await h.wait(450)
    await shot(page, '02-dense-board.png')

    // Active / selected thread with composer + open subcard bar & forked subcard
    await h.card('t-pricing').locator('.rf-card-title').first().click()
    await h.wait(200)
    await h.card('t-pricing').locator('.sidebar-toggle-btn').first().click()
    await h.wait(300)
    await h.cam.fit(['t-pricing'], { padding: 36, maxZoom: 0.94, top: 24, bottom: 76 })
    await h.wait(450)
    await shot(page, '03-active-thread-fork.png')

    // Thread with expanded trace (thinking, tools, diff) + doc card side by side
    await h.card('t-pricing').locator('.sidebar-toggle-btn').first().click()
    await h.wait(200)
    const traceBtn = h.card('t-pricing').getByRole('button', { name: /Worked for/i }).first()
    if (await traceBtn.count()) await traceBtn.click()
    await page.mouse.move(12, 12)
    await h.wait(300)
    await h.cam.fit(['t-pricing', 'f-arch'], { padding: 36, maxZoom: 1.05, top: 28 })
    await h.wait(450)
    await shot(page, '04-thread-trace-and-doc.png')

    // Right-click Add card context menu on clean empty board space below the toolbar
    await h.cam.fit(['t-pricing', 'f-arch', 'f-pricing', 'el-deploy'], { padding: 44, top: 32 })
    await h.wait(350)
    const paneBox = await page.locator('.react-flow__pane').boundingBox()
    await page.mouse.click(paneBox.x + 560, paneBox.y + 520, { button: 'right' })
    await page.getByRole('menu', { name: 'Add card' }).waitFor({ timeout: 5000 })
    await shot(page, '05a-add-card-menu.png')
    await page.keyboard.press('Escape')
    await h.wait(200)

    // Settings / Connections modal
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('dialog', { name: 'Settings' }).waitFor()
    await h.wait(250)
    await shot(page, '05b-settings-modal.png')
    await page.keyboard.press('Escape')
    await page.getByRole('dialog', { name: 'Settings' }).waitFor({ state: 'hidden' })
    await page.locator('.react-flow__pane').click({ position: { x: 24, y: 80 } })
    await page.mouse.move(10, 10)
    await h.wait(250)

    // Narrow viewport (1024x700)
    await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]
      w.setContentSize(1024, 700)
      w.center()
    })
    await h.wait(450)
    await h.cam.fit(['t-pricing', 'f-arch', 'f-pricing', 'el-deploy'], { padding: 24, top: 28 })
    await page.mouse.move(10, 10)
    await h.wait(400)
    await shot(page, '06-narrow-viewport.png')
  } finally {
    await app.close()
    cleanup(ws)
  }
}
