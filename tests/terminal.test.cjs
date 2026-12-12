const assert = require('node:assert/strict')
const { mkdirSync, mkdtempSync, realpathSync, rmSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const { terminalOps } = require('../electron/terminal.cjs')

async function waitUntil(fn, timeoutMs = 8000) {
  const start = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for the terminal')
    await new Promise((r) => setTimeout(r, 50))
  }
}

test('terminal backend runs a real shell: commands finish with exit codes, cwd persists, interrupts, screen text', async () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'codeboard-term-')))
  const sub = path.join(dir, 'sub')
  mkdirSync(sub)
  const cardId = 'term-test-1'

  try {
    const init = terminalOps.ensure({ cardId, cwd: dir, cols: 100, rows: 30 })
    assert.equal(init.cwd, dir)
    assert.equal(init.running, false)

    const res = await terminalOps.run({ cardId, command: 'echo hello-codeboard && cd sub', waitMs: 15000 })
    assert.equal(res.finished, true, 'the shell reports the command finished')
    assert.equal(res.exitCode, 0)
    assert.match(res.output, /hello-codeboard/)
    assert.equal(realpathSync(res.cwd), sub, 'cwd persists after cd')

    const failed = await terminalOps.run({ cardId, command: 'false', waitMs: 10000 })
    assert.equal(failed.exitCode, 1)

    // A long-running command shows as running and Ctrl+C stops it.
    await terminalOps.run({ cardId, command: 'sleep 30' })
    await waitUntil(async () => (await terminalOps.read({ cardId })).running)
    await assert.rejects(terminalOps.run({ cardId, command: 'echo busy' }), /already running/)
    terminalOps.interrupt({ cardId })
    await waitUntil(async () => !(await terminalOps.read({ cardId })).running)

    // Raw input reaches the shell like typing.
    terminalOps.write({ cardId, data: 'echo typed-$((40+2))\r' })
    await waitUntil(async () => /typed-42/.test((await terminalOps.read({ cardId })).text))

    terminalOps.clear({ cardId })
    const cleared = terminalOps.ensure({ cardId })
    assert.doesNotMatch(cleared.buffer, /hello-codeboard/)
  } finally {
    terminalOps.dispose({ cardId })
    assert.equal(await terminalOps.read({ cardId }), null)
    rmSync(dir, { recursive: true, force: true })
  }
})
