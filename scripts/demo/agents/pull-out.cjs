// Scripted agent for docs/pull-out.gif: the second thread answers using the card dragged into it.
const { think, say, tool } = require('./common.cjs')

module.exports = function pullOutScript(message) {
  if (/hero/i.test(message)) {
    return {
      run: async (api) => {
        await tool(api, { category: 'mcp', name: 'card_read', title: 'Read card “Recommendation”', ms: 650 })
        await think(api, 'The research says people quit before they see it working, so the hero should lead with the demo, not features.', { tickMs: 40 })
        return say(
          api,
          'Here’s a hero built around that finding:\n\n**See it working in 30 seconds.**\n\nNo setup tour. Press play and watch an agent ship a real change, then try it on your own repo.\n\n*Buttons:* **Watch the demo** · Start free',
          { tickMs: 34 },
        )
      },
    }
  }
  return undefined
}
