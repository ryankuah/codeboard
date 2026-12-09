// Scripted agent for docs/hero.gif: add a waitlist form, answer a fork, build a signups widget, deploy.
const { tool, edit, think, say } = require('./common.cjs')
const { WAITLIST_FORM } = require('../fixtures/waitlist-form.cjs')
const widgets = require('./widgets.cjs')

const FORM_PATCH = `@@ -16,1 +16,6 @@
-    <!-- waitlist -->
+    <form id="waitlist">
+      <input name="email" type="email" placeholder="you@company.com" required>
+      <button>Join the waitlist</button>
+    </form>
+    <p class="note" id="note">Join 1,200 teams on the waitlist.</p>`

const API_PATCH = `@@ -4,0 +5,6 @@
+app.post('/api/waitlist', async (c) => {
+  const { email } = await c.req.json()
+  if (!email?.includes('@')) return c.json({ error: 'Invalid email' }, 400)
+  await db.insert('signups', { email, created_at: Date.now() })
+  return c.json({ ok: true })
+})`

module.exports = function heroScript(message) {
  if (/waitlist form/i.test(message)) {
    return {
      run: async (api) => {
        await think(api, 'The page is static; I need a form in site/index.html and an endpoint that writes to the signups table.', { tickMs: 34 })
        await tool(api, { category: 'read', name: 'Read', title: 'Read site/index.html', ms: 450 })
        await edit(api, { path: 'src/server.ts', patch: API_PATCH, ms: 650 })
        const html = api.readFile('site/index.html')
        await edit(api, { path: 'site/index.html', patch: FORM_PATCH, write: html.replace('<!-- waitlist -->', WAITLIST_FORM), ms: 600 })
        await tool(api, { category: 'command', name: 'Bash', title: 'npm test', output: '✓ 24 passed', exitCode: 0, ms: 700 })
        return say(api, 'Added a **waitlist form** under the hero. Emails go to `POST /api/waitlist` and are saved in the `signups` table. Tests pass.')
      },
    }
  }
  if (/spam/i.test(message)) {
    return {
      run: async (api) => {
        await think(api, 'Cheap options first: a honeypot field and a rate limit per IP.', { tickMs: 30 })
        return say(api, 'Start with a hidden **honeypot** field and a rate limit of 5 signups per IP per hour. Add a captcha only if spam gets through.')
      },
    }
  }
  if (/^deploy/i.test(message.trim())) {
    return {
      run: async (api) => {
        const item = { id: 'deploy-cmd', kind: 'tool', category: 'command', name: 'Bash', title: 'npm run deploy', status: 'running', at: Date.now() }
        api.emit(item)
        api.writeFile('.deploy/status.json', JSON.stringify({ state: 'building', commit: 'e4b7f21', at: Date.now() }))
        await api.sleep(3000)
        api.writeFile('.deploy/status.json', JSON.stringify({ state: 'ready', commit: 'e4b7f21', at: Date.now() }))
        api.emit({ ...item, status: 'completed', exitCode: 0, output: 'Deployed e4b7f21 to https://orbit.app' })
        return say(api, 'Deployed **e4b7f21**. orbit.app is live with the waitlist form.')
      },
    }
  }
  return widgets(message)
}
