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
    if (req.type === 'control_request') return reply({
      type: 'control_response',
      response: {
        request_id: 'init-1',
        response: {
          models: [
            { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default' },
            { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5' },
            { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' },
          ],
        },
      },
    })
    log(req.method)
    if (req.method === 'initialized') return
    let result = {}
    if (req.method === 'initialize') result = {}
    if (req.method === 'model/list') result = { data: [{ model: 'local-test-model' }] }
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
  for (const name of ['codex', 'claude', 'agy']) providerStub(path.join(dir, name))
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
  const detected = await detect()
  assert.deepEqual(detected.value.providers.map(p => p.id), ['codex', 'claude', 'antigravity'])
  assert.ok(detected.value.providers.every(p => p.installed))
  assert.deepEqual(calls(), [])
  assert.equal((await agent.handle('start', { message: 'no connection', planDir: dir })).ok, false)
  assert.deepEqual(calls(), [])

  for (const provider of ['codex', 'claude']) {
    const command = path.join(dir, provider)
    const login = { codex: 'login', claude: 'auth login' }[provider]
    const before = calls().length
    const setup = await connect(provider, command)
    assert.equal(setup.ok, true, setup.error)
    assert.ok(setup.value.models.length)
    if (provider === 'claude') {
      assert.equal(setup.value.defaultModel, 'opus')
      assert.deepEqual(setup.value.models, ['opus', 'sonnet'])
    }
    assert.equal((await connect(provider, command)).ok, true)
    const entries = calls().slice(before)
    assert.ok(entries.every(entry => entry.startsWith(provider + ' ')), 'only the selected provider runs')
    assert.equal(entries.filter(entry => entry === provider + ' ' + login).length, 1, 'signed-in connections skip login')
    await detect()
    assert.equal(calls().length, before + entries.length, 'reopening with credentials remains passive')
  }

  process.env.CODEX_API_KEY = 'test-only'
  process.env.ANTHROPIC_API_KEY = 'test-only'
  const configured = calls().length
  assert.ok((await connect('codex')).ok)
  assert.ok((await connect('claude')).ok)
  assert.ok(!calls().slice(configured).some(entry => / (?:auth|login) /.test(entry)))
})
