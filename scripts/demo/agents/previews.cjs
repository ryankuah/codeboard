// Scripted agent for docs/previews.gif: one edit, and every preview of the site reloads.
const { tool, edit, think, say } = require('./common.cjs')

module.exports = function previewsScript(message) {
  if (/headline/i.test(message)) {
    return {
      run: async (api) => {
        await think(api, 'The headline is in site/index.html. I’ll reuse the existing accent style for the key word.', { tickMs: 40 })
        await tool(api, { category: 'read', name: 'Read', title: 'Read site/index.html', ms: 500 })
        const html = api.readFile('site/index.html')
        // Leave a beat so the previews are on screen when the change lands.
        await api.sleep(1300)
        await edit(api, {
          path: 'site/index.html',
          patch: '@@ -14,1 +14,1 @@\n-    <h1>Ship faster with agents</h1>\n+    <h1>Ship in <span class="accent">minutes</span>, not weeks.</h1>',
          write: html.replace('<h1>Ship faster with agents</h1>', '<h1>Ship in <span class="accent">minutes</span>, not weeks.</h1>'),
          ms: 300,
        })
        return say(api, 'Updated the headline to **“Ship in minutes, not weeks.”** with the accent on *minutes*.')
      },
    }
  }
  return undefined
}
