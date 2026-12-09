const assert = require('node:assert/strict')
const { mkdtempSync, realpathSync, rmSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const { terminalOps } = require('../electron/terminal.cjs')

function waitForIdle(cardId, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      const s = terminalOps.read({ cardId })
      if (s && !s.running) return resolve(s)
      if (Date.now() - start > timeoutMs) return reject(new Error('Terminal timed out'))
      setTimeout(tick, 40)
    }
    tick()
  })
}

test('terminal backend runs commands, persists cwd across commands, interrupts long processes, and cleans up', async () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'codeboard-term-')))
  const sub = path.join(dir, 'sub')
  require('node:fs').mkdirSync(sub)
  const cardId = 'term-test-1'

  try {
    const init = terminalOps.ensure({ cardId, cwd: dir })
    assert.equal(init.cwd, dir)
    assert.equal(init.running, false)

    terminalOps.run({ cardId, command: 'echo hello-codeboard && cd sub', cwd: dir })
    const after = await waitForIdle(cardId)
    assert.match(after.output, /hello-codeboard/)
    assert.equal(realpathSync(after.cwd), sub, 'cwd persists after cd')
    assert.equal(after.exitCode, 0)

    // Long-running command can be interrupted cleanly.
    terminalOps.run({ cardId, command: 'sleep 30' })
    assert.equal(terminalOps.read({ cardId }).running, true)
    terminalOps.interrupt({ cardId })
    const stopped = await waitForIdle(cardId)
    assert.equal(stopped.running, false)

    terminalOps.clear({ cardId })
    assert.equal(terminalOps.read({ cardId }).output, '')
  } finally {
    terminalOps.dispose({ cardId })
    assert.equal(terminalOps.read({ cardId }), null)
    rmSync(dir, { recursive: true, force: true })
  }
})
