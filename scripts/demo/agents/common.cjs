// Helpers for scripted demo turns (see scripts/demo/lib.mjs and tests/fake-agent.cjs `run`).
let seq = 0
const id = (p) => `${p}-${++seq}`

/** Show a tool call running, then finished. */
async function tool(api, { category, name, title, input, output, exitCode, ms = 500 }) {
  const item = { id: id('tool'), kind: 'tool', category, name, title: title ?? name, input, status: 'running', at: Date.now() }
  api.emit(item)
  await api.sleep(ms)
  api.emit({ ...item, status: exitCode ? 'failed' : 'completed', output, ...(exitCode !== undefined ? { exitCode } : {}) })
}

/** A file edit: optionally write the file, then show the diff row. */
async function edit(api, { path, patch, write, ms = 450 }) {
  const additions = (patch.match(/^\+(?!\+\+)/gm) || []).length
  const deletions = (patch.match(/^-(?!--)/gm) || []).length
  const item = { id: id('fc'), kind: 'fileChange', path, operation: 'edit', patch, additions, deletions, status: 'running', at: Date.now() }
  api.emit(item)
  await api.sleep(ms)
  if (write !== undefined) api.writeFile(path, write)
  api.emit({ ...item, status: 'completed' })
}

async function think(api, text, { title = 'Thinking', tickMs = 35 } = {}) {
  await api.stream(id('reason'), text, { kind: 'reasoning', title, tickMs })
}

async function say(api, text, { tickMs = 32, wordsPerTick = 3 } = {}) {
  return api.stream(id('text'), text, { tickMs, wordsPerTick })
}

module.exports = { tool, edit, think, say, id }
