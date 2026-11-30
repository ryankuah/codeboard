const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createAgentBridge } = require('../electron/agent.cjs')

// Each executable speaks just enough of its CLI protocol to record process starts and auth requests.
function providerStub(bin) {
  const script = `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const name = path.basename(process.argv[1])
const args = process.argv.slice(2)
const dir = path.dirname(process.argv[1])
const session = path.join(dir, name + '.signed-in')
const log = line => fs.appendFileSync(path.join(dir, 'calls'), name + ' ' + line + '\\n')
const reply = value => console.log(JSON.stringify(value))
log(args.join(' '))
if (args.join(' ') === 'login status') {
  if (!fs.existsSync(session)) { console.error('Not logged in'); process.exitCode = 1 }
} else if (args.join(' ') === 'auth status') {
  reply({ loggedIn: fs.existsSync(session) })
  if (!fs.existsSync(session)) process.exitCode = 1
} else if (['login', 'auth login'].includes(args.join(' '))) {
  fs.writeFileSync(session, '')
} else {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const req = JSON.parse(line)
    if (req.type === 'control_request') return reply({ type: 'control_response', response: { request_id: 'init-1', response: { models: [{ value: 'sonnet' }] } } })
    log(req.method)
    if (req.method === 'initialized') return
    let result = {}
    if (req.method === 'initialize') result = { authMethods: [{ id: 'oauth-personal' }] }
    if (req.method === 'model/list') result = { data: [{ model: 'local-test-model' }] }
    if (req.method === 'session/new') {
      if (fs.existsSync(path.join(dir, 'broken'))) return reply({ id: req.id, error: { code: -32603, message: 'Setup failure' } })
      if (!fs.existsSync(session)) return reply({ id: req.id, error: { code: -32000, message: 'Authentication required' } })
      result = { sessionId: 'ready', configOptions: [{ id: 'model', type: 'select', currentValue: 'sample', options: [{ value: 'sample' }] }] }
    }
    if (req.method === 'authenticate') fs.writeFileSync(session, '')
    reply({ id: req.id, result })
  })
}`
  fs.writeFileSync(bin, script, { mode: 0o755 })
}

test('provider detection stays passive and only explicit setup can initiate login', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeboard-cli-test-'))
  const credentialKeys = ['CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']
  const savedCredentials = new Map(credentialKeys.map(key => [key, process.env[key]]))
  for (const key of credentialKeys) delete process.env[key]
  const priorPath = process.env.PATH
  process.env.PATH = dir + path.delimiter + priorPath
  for (const name of ['codex', 'claude', 'agy', 'gemini']) providerStub(path.join(dir, name))
  const agent = createAgentBridge()
  t.after(() => {
    agent.close()
    for (const [key, value] of savedCredentials) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    process.env.PATH = priorPath
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const log = path.join(dir, 'calls')
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []
  const detect = () => agent.handle('detect', { refresh: true })
  const connect = (provider, command) => agent.handle('connect', { connection: { provider, command } })
  assert.ok((await detect()).value.providers.every(p => p.installed))
  assert.deepEqual(calls(), [])
  assert.equal((await agent.handle('start', { message: 'no connection', planDir: dir })).ok, false)
  assert.deepEqual(calls(), [])

  for (const provider of ['codex', 'claude', 'antigravity', 'gemini']) {
    const id = provider === 'gemini' ? 'antigravity' : provider
    const name = provider === 'antigravity' ? 'agy' : provider
    const command = path.join(dir, name)
    const login = { codex: 'login', claude: 'auth login', agy: 'authenticate', gemini: 'authenticate' }[name]
    const before = calls().length
    const setup = await connect(id, command)
    assert.equal(setup.ok, true, setup.error)
    assert.ok(setup.value.models.length)
    assert.equal((await connect(id, command)).ok, true)
    const entries = calls().slice(before)
    assert.ok(entries.every(entry => entry.startsWith(name + ' ')), 'only the selected provider runs')
    assert.equal(entries.filter(entry => entry === name + ' ' + login).length, 1, 'signed-in connections skip login')
    assert.ok(!entries.includes(name + ' session/prompt'), 'setup never sends a planner prompt')
    await detect()
    assert.equal(calls().length, before + entries.length, 'reopening with credentials remains passive')
  }

  process.env.CODEX_API_KEY = 'test-only'
  process.env.ANTHROPIC_API_KEY = 'test-only'
  const configured = calls().length
  assert.ok((await connect('codex')).ok)
  assert.ok((await connect('claude')).ok)
  assert.ok(!calls().slice(configured).some(entry => / (?:auth|login) /.test(entry)))

  fs.writeFileSync(path.join(dir, 'broken'), '')
  const before = calls().length
  assert.equal((await connect('antigravity')).ok, false)
  assert.ok(!calls().slice(before).includes('agy authenticate'), 'ordinary provider errors do not trigger OAuth')
  fs.unlinkSync(path.join(dir, 'broken'))
  fs.unlinkSync(path.join(dir, 'agy.signed-in'))
  const started = await agent.handle('start', { message: 'Plan', planDir: dir, connection: { provider: 'antigravity' } })
  assert.equal(started.ok, true)
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const show = await agent.handle('show', { thread: started.value.threadId })
    if (show.value.thread.status === 'failed') {
      assert.match(show.value.messages.at(-1).text, /Reconnect/)
      assert.ok(!calls().slice(before).includes('agy authenticate'))
      return
    }
    await new Promise(r => setTimeout(r, 20))
  }
  assert.fail('Expired planning session did not settle')
})
