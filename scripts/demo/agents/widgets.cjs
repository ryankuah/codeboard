// Scripted agent for docs/widgets.gif (and the hero): builds the signups widget with card_create.
const { tool, think, say } = require('./common.cjs')
const { SIGNUPS_WIDGET } = require('../fixtures/widgets.cjs')

module.exports = function widgetsScript(message) {
  if (/signups/i.test(message) && /widget|show/i.test(message)) {
    return {
      run: async (api) => {
        await think(api, 'Signups are in data/waitlist.db. A widget can query it with sqlite3 and refresh every second.', { tickMs: 38 })
        await tool(api, { category: 'command', name: 'Bash', title: 'sqlite3 data/waitlist.db .schema signups', output: 'CREATE TABLE signups(id INTEGER PRIMARY KEY, email TEXT NOT NULL, created_at TEXT NOT NULL);', exitCode: 0, ms: 600 })
        await tool(api, { category: 'mcp', name: 'card_create', title: 'Create widget “Waitlist signups”', ms: 300 })
        await api.mcp('card_create', { kind: 'html', title: 'Waitlist signups', content: SIGNUPS_WIDGET })
        return say(api, 'Added a live **Waitlist signups** widget beside this thread. It reads `data/waitlist.db` every second, so new signups show up on their own.')
      },
    }
  }
  return undefined
}
