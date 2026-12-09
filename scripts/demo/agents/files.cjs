// Scripted agent for docs/files.gif: the agent edits the essay file and the doc card follows.
const { tool, edit, say } = require('./common.cjs')

const INTRO_OLD = 'Remote work did not kill the office so much as reveal what it had been doing all along. A lot of what we used to call collaboration turned out to be proximity: overhearing a decision, interrupting someone at their desk, the question in the hallway that quietly saved a week of work.'
const INTRO_NEW = 'Remote work didn’t kill the office. It showed what the office was for: proximity. Overheard decisions, quick interruptions, the hallway question that saved a week.'

module.exports = function filesScript(message) {
  if (/intro/i.test(message)) {
    return {
      run: async (api) => {
        await tool(api, { category: 'read', name: 'Read', title: 'Read essay.md', ms: 600 })
        const text = api.readFile('essay.md')
        await edit(api, {
          path: 'essay.md',
          patch: `@@ -3,1 +3,1 @@\n-${INTRO_OLD}\n+${INTRO_NEW}`,
          write: text.replace(INTRO_OLD, INTRO_NEW),
          ms: 700,
        })
        return say(api, 'Tightened the intro from 50 words to 24 and kept your point about proximity. The rest is unchanged.')
      },
    }
  }
  return undefined
}
module.exports.INTRO_OLD = INTRO_OLD
