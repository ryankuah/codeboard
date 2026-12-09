// Scripted agent for docs/threads.gif: a thread making a change with a live trace, then a fork.
const { tool, edit, think, say } = require('./common.cjs')

const PATCH = `@@ -14,9 +14,18 @@ export function Pricing() {
-  const price = plan.monthly
+  const [annual, setAnnual] = useState(false)
+  const price = annual ? plan.annual / 12 : plan.monthly
   return (
     <section className="pricing">
+      <Toggle
+        checked={annual}
+        onChange={setAnnual}
+        label="Billed yearly · save 20%"
+      />
       <PlanCard plan={plan} price={price} />`

module.exports = function threadsScript(message) {
  if (/annual/i.test(message) && !/slider/i.test(message)) {
    return {
      run: async (api) => {
        await think(api, 'The plan prices come from plans.ts. The card only knows the monthly price, so I need a toggle and a derived price.', { tickMs: 55 })
        await tool(api, { category: 'read', name: 'Read', title: 'Read src/pricing.tsx', ms: 700 })
        await tool(api, { category: 'search', name: 'Grep', title: 'Search “annual” in src/', output: 'src/plans.ts:8  annual: 288', ms: 750 })
        await edit(api, { path: 'src/pricing.tsx', patch: PATCH, ms: 900 })
        await tool(api, { category: 'command', name: 'Bash', title: 'npm test', output: '✓ 14 tests passed', exitCode: 0, ms: 1100 })
        return say(
          api,
          'Added a **Billed yearly** toggle to the pricing page.\n\n- Annual shows the per-month price, with *save 20%* beside it.\n- The toggle remembers your choice while you browse.\n- Tests pass.',
        )
      },
    }
  }
  if (/slider/i.test(message)) {
    return {
      run: async (api) => {
        await think(api, 'Comparing a two-state toggle with a slider for a binary choice.', { tickMs: 30 })
        return say(api, 'A slider suggests a range, but billing is a yes/no choice, so a **toggle** reads better. Keep the toggle, and show the yearly saving right on it so the choice is obvious.')
      },
    }
  }
  return undefined
}
