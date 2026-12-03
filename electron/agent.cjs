// Direct agent runner for Codex, Claude Code, and Google Antigravity.
// Replaces the T3 Code bridge: spawns the selected local agent CLI per turn,
// applying the globally active connection & model to all planner chats.
const { spawn, execFile } = require('node:child_process')
const exec = require('node:util').promisify(execFile)
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const EXTRA_PATHS = [
  path.join(os.homedir(), '.local', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
]

const PROVIDERS = [
  {
    id: 'codex',
    label: 'Codex',
    binaries: ['codex'],
    fallbackModels: [],
  },
  {
    id: 'claude',
    label: 'Claude Code',
    binaries: ['claude'],
    fallbackModels: [
      { id: 'sonnet', name: 'Sonnet', isDefault: true },
      { id: 'opus', name: 'Opus' },
      { id: 'haiku', name: 'Haiku' },
    ],
  },
  {
    id: 'antigravity',
    label: 'Google Antigravity',
    binaries: ['antigravity', 'agy', 'gemini'],
    fallbackModels: [],
  },
]

const PROBE_TIMEOUT_MS = 8_000
const SIGN_IN_TIMEOUT_MS = 5 * 60_000

function buildEnv() {
  const cur = process.env.PATH || ''
  const parts = cur.split(path.delimiter).filter(Boolean)
  for (const dir of EXTRA_PATHS) if (!parts.includes(dir)) parts.push(dir)
  return { ...process.env, PATH: parts.join(path.delimiter) }
}

function findBinary(names) {
  const env = buildEnv()
  const dirs = env.PATH.split(path.delimiter).filter(Boolean)
  for (const name of names) {
    if (!name) continue
    if (name.includes(path.sep)) {
      if (fs.existsSync(name)) return name
      continue
    }
    for (const dir of dirs) {
      const full = path.join(dir, name)
      try {
        fs.accessSync(full, fs.constants.X_OK)
        return full
      } catch {
        /* keep looking */
      }
    }
  }
  return ''
}

function isExecutable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findManagedAntigravity() {
  const home = os.homedir()
  const platformArch = `${process.platform}-${process.arch}`
  const base = path.join(home, '.t3', 'tools', 'antigravity-acp', platformArch)
  const activeFile = path.join(base, 'active.json')
  try {
    const active = JSON.parse(fs.readFileSync(activeFile, 'utf8'))
    if (!active || typeof active.releaseId !== 'string' || !active.releaseId.trim()) return null
    const dir = path.join(base, 'versions', active.releaseId.trim())
    const binName = process.platform === 'win32' ? 'agy_acp_server.exe' : 'agy_acp_server.par'
    const harnessName = process.platform === 'win32' ? 'localharness_external.exe' : 'localharness_external'
    const bin = path.join(dir, binName)
    const harness = path.join(dir, harnessName)
    if (!isExecutable(bin) || !isExecutable(harness)) return null
    let profileDir = ''
    const profilesRoot = path.join(home, '.t3', 'userdata', 'providers', 'antigravity')
    if (fs.existsSync(profilesRoot)) {
      const entries = fs.readdirSync(profilesRoot).filter((d) => !d.startsWith('.'))
      if (entries[0]) profileDir = path.join(profilesRoot, entries[0])
    }
    return { bin, harness, profileDir, acp: true }
  } catch {
    return null
  }
}

function isAcpAntigravityBin(bin) {
  const base = path.basename(bin).toLowerCase()
  return (
    base === 'antigravity' ||
    base === 'agy' ||
    base === 'agy.exe' ||
    base === 'antigravity.exe' ||
    base === 'agy_acp_server.par' ||
    base === 'agy_acp_server.exe'
  )
}

function resolveAntigravityRuntime(custom) {
  if (custom && custom.trim()) {
    const bin = findBinary([custom.trim()]) || custom.trim()
    const base = path.basename(bin).toLowerCase()
    if (base === 'agy_acp_server.par' || base === 'agy_acp_server.exe') {
      const harness = path.join(path.dirname(bin), process.platform === 'win32' ? 'localharness_external.exe' : 'localharness_external')
      return { bin, harness: isExecutable(harness) ? harness : '', profileDir: '', acp: true }
    }
    return { bin, harness: '', profileDir: '', acp: isAcpAntigravityBin(bin) }
  }
  const cli = findBinary(['antigravity', 'agy'])
  if (cli) return { bin: cli, harness: '', profileDir: '', acp: true }
  const managed = findManagedAntigravity()
  if (managed) return managed
  const gemini = findBinary(['gemini'])
  if (gemini) return { bin: gemini, harness: '', profileDir: '', acp: false }
  return null
}

function resolveCommand(providerId, custom) {
  if (providerId === 'antigravity') {
    const rt = resolveAntigravityRuntime(custom)
    if (!rt) throw new Error('Google Antigravity CLI (antigravity, agy, or gemini) was not found. Install it or set a custom command in Connections.')
    return rt.bin
  }
  if (custom && custom.trim()) {
    const hit = findBinary([custom.trim()])
    return hit || custom.trim()
  }
  const spec = PROVIDERS.find((p) => p.id === providerId)
  if (!spec) throw new Error('Unknown provider: ' + providerId)
  const hit = findBinary(spec.binaries)
  if (!hit) throw new Error(`${spec.label} CLI (${spec.binaries[0]}) was not found on PATH. Install it or set a custom command in Connections.`)
  return hit
}

// ─── Dynamic model catalog parsing & discovery (modeled on T3 Code) ──────────

function normalizeModelOptions(raw) {
  const seen = new Set()
  const out = []
  for (const item of raw || []) {
    const id = typeof item?.id === 'string' ? item.id.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : id
    out.push({ id, name, ...(item.isDefault ? { isDefault: true } : {}) })
  }
  if (out.length && !out.some((m) => m.isDefault)) out[0].isDefault = true
  return out
}

function parseCodexModelList(data) {
  if (!Array.isArray(data)) return []
  return normalizeModelOptions(
    data
      .filter((m) => m && typeof m.model === 'string' && !m.hidden)
      .map((m) => ({
        id: m.model,
        name: m.displayName || m.model,
        isDefault: Boolean(m.isDefault),
      })),
  )
}

function parseCodexModelsCache(rawJson) {
  try {
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson
    const list = Array.isArray(parsed?.models) ? parsed.models : Array.isArray(parsed) ? parsed : []
    const visible = list
      .filter((m) => m && typeof m.slug === 'string' && m.visibility !== 'hide' && m.supported_in_api !== false)
      .sort((a, b) => (Number(a.priority) || 999) - (Number(b.priority) || 999))
    return normalizeModelOptions(
      visible.map((m, idx) => ({
        id: m.slug,
        name: m.display_name || m.slug,
        isDefault: idx === 0,
      })),
    )
  } catch {
    return []
  }
}

function readCodexModelsCache(env) {
  const codexHome = (env?.CODEX_HOME && env.CODEX_HOME.trim()) || path.join(os.homedir(), '.codex')
  const cachePath = path.join(codexHome, 'models_cache.json')
  try {
    return parseCodexModelsCache(fs.readFileSync(cachePath, 'utf8'))
  } catch {
    return []
  }
}

function parseClaudeInitModels(list) {
  if (!Array.isArray(list)) return []
  const filtered = list
    .filter((m) => m && typeof m.value === 'string' && m.value.trim() && m.value.trim().toLowerCase() !== 'default')
    .map((m) => ({
      id: m.value.trim(),
      name: (typeof m.displayName === 'string' && m.displayName.trim()) || m.value.trim(),
      isDefault: m.value.trim() === 'sonnet',
    }))
  return normalizeModelOptions(filtered)
}

function parseAntigravitySessionModels(result) {
  if (!result || typeof result !== 'object') return []
  const config = Array.isArray(result.configOptions)
    ? result.configOptions.find((o) => o && (o.id === 'model' || o.category === 'model'))
    : undefined
  const currentId = config?.type === 'select' ? config.currentValue : result.models?.currentModelId
  let entries = []
  if (config?.type === 'select' && Array.isArray(config.options)) {
    entries = config.options.flatMap((entry) => (entry && 'value' in entry ? [entry] : Array.isArray(entry?.options) ? entry.options : []))
  } else if (Array.isArray(result.models?.availableModels)) {
    entries = result.models.availableModels.map((m) => ({ value: m.modelId, name: m.name }))
  }
  return normalizeModelOptions(
    entries
      .filter((e) => e && typeof e.value === 'string' && e.value.trim())
      .map((e) => ({
        id: e.value.trim(),
        name: (typeof e.name === 'string' && e.name.trim()) || e.value.trim(),
        isDefault: Boolean(currentId && e.value.trim() === currentId),
      })),
  )
}

function killQuietly(child) {
  try {
    child.kill('SIGTERM')
  } catch {
    /* already exited */
  }
}

/** Queries live models from `codex app-server` via JSON-RPC `model/list`, falling back to `~/.codex/models_cache.json`. */
function discoverCodexModels(bin, env, signal) {
  return new Promise((resolve) => {
    const models = []
    let settled = false
    const done = (list) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      killQuietly(child)
      const normalized = parseCodexModelList(list)
      resolve(normalized.length ? normalized : readCodexModelsCache(env))
    }

    let child
    try {
      child = spawn(bin, ['app-server'], { env, signal, cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] })
    } catch {
      resolve(readCodexModelsCache(env))
      return
    }

    const timer = setTimeout(() => done(models), PROBE_TIMEOUT_MS)
    let buf = ''
    let nextId = 2
    const pendingListIds = new Set()

    const send = (obj) => {
      try {
        child.stdin.write(JSON.stringify(obj) + '\n')
      } catch {
        done(models)
      }
    }

    const requestPage = (cursor) => {
      const id = nextId++
      pendingListIds.add(id)
      send({ jsonrpc: '2.0', id, method: 'model/list', params: cursor ? { cursor } : {} })
    }

    child.stdout.on('data', (chunk) => {
      buf += String(chunk)
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line.startsWith('{')) continue
        try {
          const msg = JSON.parse(line)
          if (msg.id === 1) {
            if (msg.error) {
              done([])
              return
            }
            send({ jsonrpc: '2.0', method: 'initialized' })
            requestPage(undefined)
          } else if (pendingListIds.has(msg.id)) {
            pendingListIds.delete(msg.id)
            if (Array.isArray(msg.result?.data)) models.push(...msg.result.data)
            if (msg.result?.nextCursor) requestPage(msg.result.nextCursor)
            else done(models)
          }
        } catch {
          /* ignore non-JSON line */
        }
      }
    })
    child.stdin.on('error', () => done([]))
    child.on('error', () => done(models))
    child.on('close', () => done(models))

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'codeboard', title: 'Codeboard', version: require('../package.json').version },
        capabilities: { experimentalApi: true },
      },
    })
  })
}

/** Queries live models from Claude Code's local stream-json `initialize` handshake (no API turn). */
function discoverClaudeModels(bin, env, signal) {
  return new Promise((resolve) => {
    let settled = false
    const done = (list) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      killQuietly(child)
      resolve(parseClaudeInitModels(list))
    }

    let child
    try {
      child = spawn(
        bin,
        ['--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose', '--permission-mode', 'default', '--setting-sources', 'user'],
        { env, signal, cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] },
      )
    } catch {
      resolve([])
      return
    }

    const timer = setTimeout(() => done([]), PROBE_TIMEOUT_MS)
    let buf = ''

    child.stdout.on('data', (chunk) => {
      buf += String(chunk)
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line.startsWith('{')) continue
        try {
          const msg = JSON.parse(line)
          if (msg.type === 'control_response' && msg.response?.request_id === 'init-1') {
            done(msg.response?.response?.models || [])
            return
          }
        } catch {
          /* ignore non-JSON line */
        }
      }
    })
    child.stdin.on('error', () => done([]))
    child.on('error', () => done([]))
    child.on('close', () => done([]))

    try {
      child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } }) + '\n')
    } catch {
      done([])
    }
  })
}

function antigravitySpawnConfig(rt, env) {
  const args = rt.harness ? (process.platform === 'linux' ? ['--uid='] : []) : rt.acp ? ['acp'] : ['--acp']
  const spawnEnv = {
    ...env,
    ...(rt.harness ? { ANTIGRAVITY_HARNESS_PATH: rt.harness } : {}),
    ...(rt.profileDir && !env.GEMINI_CLI_HOME ? { GEMINI_CLI_HOME: rt.profileDir } : {}),
  }
  return { args, env: spawnEnv }
}

function providerStatus(p, bin, catalog) {
  const modelOptions = catalog.length ? catalog : p.fallbackModels
  const preferred = modelOptions.find(model => model.isDefault) ?? modelOptions[0]
  return {
    id: p.id, label: p.label, installed: Boolean(bin), command: bin || p.binaries[0],
    defaultModel: preferred?.id || '', models: modelOptions.map(m => m.id), modelOptions,
    live: catalog.length > 0,
  }
}

// Safe to call on every launch. Only inspect executable paths and the local model cache.
function detectProviders() {
  return PROVIDERS.map(p => {
    const bin = p.id === 'antigravity' ? resolveAntigravityRuntime('')?.bin : findBinary(p.binaries)
    return providerStatus(p, bin, p.id === 'codex' ? readCodexModelsCache(buildEnv()) : [])
  })
}

async function ensureCliLogin(provider, bin, env, signal) {
  const codex = provider === 'codex'
  // Non-interactive CLIs can be configured independently of an OAuth account.
  if (codex && env.CODEX_API_KEY) return
  if (!codex && (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.CLAUDE_CODE_OAUTH_TOKEN ||
      ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].some(key => /^(1|true)$/i.test(env[key] || '')))) return
  const statusArgs = codex ? ['login', 'status'] : ['auth', 'status']
  const options = { env, signal, cwd: os.tmpdir(), timeout: PROBE_TIMEOUT_MS }
  let output
  try {
    const result = await exec(bin, statusArgs, options)
    if (codex) return
    output = result.stdout
  } catch (error) {
    if (signal.aborted) throw signal.reason
    if (codex && error.code === 1 && /not (logged|signed) in/i.test(error.stdout + error.stderr)) output = ''
    else if (!codex && error.code === 1) output = error.stdout
    else throw new Error('Could not check sign-in status. Verify the CLI command and try again.')
  }
  if (!codex) {
    let status
    try { status = JSON.parse(output) } catch { /* Unrecognized CLI response. */ }
    if (status?.loggedIn === true) return
    if (status?.loggedIn !== false) throw new Error('Claude Code did not report its sign-in status. Check the CLI command and try again.')
  }
  try {
    await exec(bin, codex ? ['login'] : ['auth', 'login'], { ...options, timeout: SIGN_IN_TIMEOUT_MS })
  } catch {
    if (signal.aborted) throw signal.reason
    throw new Error('Sign-in did not finish. Try again or sign in with the CLI in your terminal.')
  }
}

async function connectProvider(connection, signal) {
  const p = PROVIDERS.find(p => p.id === connection?.provider)
  if (!p) throw new Error('Choose a provider to connect.')
  const env = buildEnv()
  const bin = resolveCommand(p.id, connection.command)
  let models
  if (p.id === 'antigravity') {
    const rt = resolveAntigravityRuntime(connection.command)
    models = await runAntigravityAcp({ rt, cwd: os.tmpdir(), env, setupOnly: true, signal })
  } else {
    await ensureCliLogin(p.id, bin, env, signal)
    signal.throwIfAborted()
    models = p.id === 'codex' ? await discoverCodexModels(bin, env, signal) : await discoverClaudeModels(bin, env, signal)
  }
  signal.throwIfAborted()
  return providerStatus(p, bin, models)
}

// ─── Turn output parsers & runners ───────────────────────────────────────────

function parseCodexOutput(stdout) {
  let sessionId = ''
  let error = ''
  const messages = []
  for (const raw of stdout.split('\n')) {
    const line = raw.trim()
    if (!line.startsWith('{')) continue
    try {
      const ev = JSON.parse(line)
      if (ev.type === 'thread.started' && ev.thread_id) sessionId = String(ev.thread_id)
      if (ev.type === 'item.completed' && ev.item) {
        if (ev.item.type === 'agent_message' && typeof ev.item.text === 'string') messages.push(ev.item.text)
        else if (typeof ev.item.text === 'string' && ev.item.role === 'assistant') messages.push(ev.item.text)
      }
      if (ev.type === 'turn.failed') {
        const msg = ev.error?.message || ev.message
        if (typeof msg === 'string' && msg.trim()) error = msg.trim()
      } else if (ev.type === 'error') {
        const msg = ev.message || ev.error?.message
        if (typeof msg === 'string' && msg.trim() && !error) error = msg.trim()
      }
      if (typeof ev.result === 'string' && ev.result.trim()) messages.push(ev.result)
    } catch {
      /* ignore non-JSON line */
    }
  }
  return { sessionId, text: messages.at(-1)?.trim() || (error ? '' : stdout.trim()), error }
}

function parseClaudeOutput(stdout) {
  const trimmed = stdout.trim()
  try {
    const data = JSON.parse(trimmed)
    return {
      sessionId: typeof data.session_id === 'string' ? data.session_id : '',
      text: typeof data.result === 'string' ? data.result.trim() : trimmed,
      error: data.is_error ? String(data.result || 'Claude Code returned an error') : '',
    }
  } catch {
    return { sessionId: '', text: trimmed, error: '' }
  }
}

function parseGenericOutput(stdout) {
  const trimmed = stdout.trim()
  try {
    const data = JSON.parse(trimmed)
    const text = data.result ?? data.response ?? data.text ?? data.message
    const sessionId = data.session_id ?? data.sessionId ?? data.thread_id ?? ''
    if (typeof text === 'string') return { sessionId: String(sessionId), text: text.trim() }
  } catch {
    /* plain text response */
  }
  return { sessionId: '', text: trimmed }
}

function runAntigravityAcp({ rt, model, message, cwd, sessionId, children, env, setupOnly = false, signal }) {
  return new Promise((resolve, reject) => {
    const cfg = antigravitySpawnConfig(rt, env)
    const child = spawn(rt.bin, cfg.args, { cwd, env: cfg.env, stdio: ['pipe', 'pipe', 'pipe'] })
    children?.add(child)

    let settled = false
    let buf = ''
    let stderr = ''
    let activeSessionId = sessionId || ''
    let reply = ''
    let nextId = 2
    const inflight = new Map()

    const finish = (err, value) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', abort)
      children?.delete(child)
      killQuietly(child)
      if (err) reject(err)
      else resolve(value)
    }

    const abort = () => finish(new Error('Connection setup cancelled.'))
    signal?.addEventListener('abort', abort, { once: true })
    child.stdin.on('error', error => finish(error))

    const send = (obj) => {
      try {
        child.stdin.write(JSON.stringify(obj) + '\n')
      } catch (e) {
        finish(e)
      }
    }

    const request = (method, params) =>
      new Promise((res, rej) => {
        const id = nextId++
        inflight.set(id, { res, rej })
        send({ jsonrpc: '2.0', id, method, params })
      })

    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })

    child.stdout.on('data', (chunk) => {
      buf += String(chunk)
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line.startsWith('{')) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (msg.method === 'session/update') {
          const u = msg.params?.update
          if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
            reply += u.content.text
          }
          continue
        }
        if (msg.method === 'session/request_permission' && msg.id !== undefined) {
          const opts = Array.isArray(msg.params?.options) ? msg.params.options : []
          const pick = opts.find((o) => o.kind === 'allow_always') || opts.find((o) => o.kind === 'allow_once') || opts[0]
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: !setupOnly && pick ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } },
          })
          continue
        }
        if (msg.id !== undefined && inflight.has(msg.id)) {
          const { res, rej } = inflight.get(msg.id)
          inflight.delete(msg.id)
          if (msg.error) rej(Object.assign(new Error(msg.error.message || 'Agent request failed'), { code: msg.error.code }))
          else res(msg.result)
        }
      }
    })

    child.on('error', (err) => finish(err))
    child.on('close', (code) => {
      if (!settled) {
        const detail = stderr.trim().split('\n').slice(-4).join(' ')
        finish(new Error(detail || `Google Antigravity exited with status ${code}`))
      }
    })

    ;(async () => {
      try {
        const init = await request('initialize', { protocolVersion: 1, clientInfo: { name: 'zed', version: '0.0.0' }, clientCapabilities: {} })
        let setup
        const sessionMeta = { antigravity: { disabledTools: ['run_workflow'] } }
        if (activeSessionId) {
          try {
            setup = await request('session/resume', { sessionId: activeSessionId, cwd, mcpServers: [], _meta: sessionMeta })
          } catch {
            activeSessionId = ''
          }
        }
        if (!activeSessionId) {
          const newSession = () => request('session/new', { cwd, mcpServers: [], _meta: sessionMeta })
          try {
            setup = await newSession()
          } catch (error) {
            if (error.code !== -32000) throw error
            if (!setupOnly) throw new Error('Google Antigravity needs sign-in. Choose Reconnect in Connections.')
            const methods = init?.authMethods ?? []
            const method = methods.find(m => m.id === 'oauth-personal') ?? methods.find(m => !m.type || m.type === 'agent')
            if (!method) throw new Error('Sign in with the Google CLI in your terminal, then reconnect.')
            await request('authenticate', { methodId: method.id })
            setup = await newSession()
          }
          activeSessionId = String(setup?.sessionId || '')
        }
        if (setupOnly) {
          finish(null, parseAntigravitySessionModels(setup))
          return
        }
        const wantedModel = model && model !== 'default' ? model : ''
        if (wantedModel && activeSessionId) {
          const hasConfigModel = Array.isArray(setup?.configOptions) && setup.configOptions.some((o) => o.id === 'model')
          if (hasConfigModel) {
            await request('session/set_config_option', { sessionId: activeSessionId, configId: 'model', value: wantedModel })
          } else {
            await request('session/set_model', { sessionId: activeSessionId, modelId: wantedModel })
          }
        }
        await request('session/prompt', { sessionId: activeSessionId, prompt: [{ type: 'text', text: message }] })
        finish(null, { sessionId: activeSessionId, text: reply.trim() })
      } catch (err) {
        finish(err)
      }
    })()
  })
}

function runCli({ provider, model, command, message, planDir, sessionId, children }) {
  if (!planDir || !fs.existsSync(planDir)) return Promise.reject(new Error('Planner folder is unavailable'))
  const env = buildEnv()
  const cleanModel = model && model.trim() && model.trim() !== 'default' ? model.trim() : ''

  if (provider === 'antigravity') {
    const rt = resolveAntigravityRuntime(command)
    if (!rt) {
      return Promise.reject(
        new Error('Google Antigravity CLI (antigravity, agy, or gemini) was not found. Install it or set a custom command in Connections.'),
      )
    }
    if (rt.acp) {
      return runAntigravityAcp({ rt, model: cleanModel, message, cwd: planDir, sessionId, children, env })
    }
  }

  return new Promise((resolve, reject) => {
    let bin
    try {
      bin = resolveCommand(provider, command)
    } catch (e) {
      reject(e)
      return
    }
    let args = []
    let useStdin = true

    if (provider === 'codex') {
      if (sessionId) {
        args = [
          'exec',
          'resume',
          '--json',
          '--skip-git-repo-check',
          '-c',
          'sandbox_mode="workspace-write"',
          ...(planDir ? ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([planDir])}`] : []),
          ...(cleanModel ? ['-m', cleanModel] : []),
          sessionId,
          '-',
        ]
      } else {
        args = [
          'exec',
          '--json',
          '--skip-git-repo-check',
          '--sandbox',
          'workspace-write',
          ...(planDir ? ['--add-dir', planDir] : []),
          ...(cleanModel ? ['-m', cleanModel] : []),
          '-',
        ]
      }
    } else if (provider === 'claude') {
      args = [
        '-p',
        '--output-format',
        'json',
        '--permission-mode',
        'acceptEdits',
        ...(planDir ? ['--add-dir', planDir] : []),
        ...(cleanModel ? ['--model', cleanModel] : []),
        ...(sessionId ? ['--resume', sessionId] : []),
      ]
    } else {
      // Plain Gemini / custom CLI fallback
      args = [...(cleanModel ? ['-m', cleanModel] : []), '-p', message]
      useStdin = false
    }

    const child = spawn(bin, args, { cwd: planDir, env, stdio: ['pipe', 'pipe', 'pipe'] })
    children.add(child)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (err) => {
      children.delete(child)
      reject(err)
    })
    child.on('close', (code, signal) => {
      children.delete(child)
      if (signal) {
        reject(new Error('The planner was interrupted. Send your message again to retry.'))
        return
      }
      if (provider === 'codex') {
        const out = parseCodexOutput(stdout)
        if (out.error) {
          reject(new Error(out.error))
          return
        }
        if (code !== 0) {
          const detail = stderr.trim().split('\n').slice(-4).join(' ')
          reject(new Error(detail || `Codex exited with status ${code}. Send your message again to retry.`))
          return
        }
        resolve(out)
        return
      }
      if (provider === 'claude') {
        const out = parseClaudeOutput(stdout)
        if (out.error) {
          reject(new Error(out.error))
          return
        }
        if (code !== 0) {
          const detail = (stderr || stdout).trim().split('\n').slice(-4).join(' ')
          reject(new Error(detail || `claude exited with status ${code}`))
          return
        }
        resolve(out)
        return
      }
      if (code !== 0) {
        const detail = (stderr || stdout).trim().split('\n').slice(-4).join(' ')
        reject(new Error(detail || `${provider} exited with status ${code}`))
        return
      }
      resolve(parseGenericOutput(stdout))
    })
    if (useStdin) child.stdin.end(message)
    else child.stdin.end()
  })
}

function createAgentBridge() {
  const threads = new Map()
  let setup

  const startTurn = (th, message, connection, planDir) => {
    if (!PROVIDERS.some(p => p.id === connection?.provider)) throw new Error('Add an agent connection first.')
    const conn = connection
    // Switching provider mid-planner starts a fresh CLI session on the new provider.
    if (th.provider && th.provider !== conn.provider) th.sessionId = ''
    th.provider = conn.provider
    if (planDir !== undefined && planDir !== th.planDir) th.sessionId = ''
    if (planDir !== undefined) th.planDir = planDir

    const ordinal = ++th.runs
    const runId = `run:thread:${th.id}:ordinal:${ordinal}`
    th.latestRunId = runId
    th.activeRunId = runId
    th.status = 'running'
    th.messages.push({ role: 'user', runId, text: message })

    th.children ??= new Set()
    runCli({
      provider: conn.provider,
      model: conn.model || '',
      command: conn.command || '',
      message,
      planDir: th.planDir,
      sessionId: th.sessionId,
      children: th.children,
    })
      .then((res) => {
        if (res.sessionId) th.sessionId = res.sessionId
        th.messages.push({ role: 'assistant', runId, text: res.text })
        th.activeRunId = null
        th.status = 'completed'
      })
      .catch((err) => {
        th.messages.push({ role: 'assistant', runId, text: err?.message || String(err) })
        th.activeRunId = null
        th.status = 'failed'
      })

    return { threadId: th.id, runId }
  }

  return {
    async handle(op, args = {}) {
      try {
        if (op === 'detect') {
          return { ok: true, value: { mode: 'live', providers: detectProviders() } }
        }
        if (op === 'cancelConnect') {
          setup?.abort()
          return { ok: true }
        }
        if (op === 'connect') {
          if (setup) throw new Error('Another connection is being set up.')
          setup = new AbortController()
          const signal = AbortSignal.any([setup.signal, AbortSignal.timeout(SIGN_IN_TIMEOUT_MS)])
          try {
            return { ok: true, value: await connectProvider(args.connection, signal) }
          } finally {
            setup = undefined
          }
        }
        if (op === 'start') {
          const id = 'th-' + crypto.randomUUID().slice(0, 8)
          const th = {
            id,
            planDir: String(args.planDir || ''),
            provider: '',
            sessionId: '',
            runs: 0,
            messages: [],
            status: 'running',
            activeRunId: null,
            latestRunId: null,
          }
          threads.set(id, th)
          return { ok: true, value: startTurn(th, String(args.message || ''), args.connection, th.planDir) }
        }
        if (op === 'send') {
          let th = threads.get(String(args.thread))
          // After an app restart, recreate the in-memory thread entry transparently.
          if (!th) {
            const id = String(args.thread || 'th-' + crypto.randomUUID().slice(0, 8))
            th = {
              id,
              planDir: String(args.planDir || ''),
              provider: '',
              sessionId: '',
              runs: Number(args.runs || 0),
              messages: [],
              status: 'idle',
              activeRunId: null,
              latestRunId: null,
            }
            threads.set(id, th)
          }
          return { ok: true, value: startTurn(th, String(args.message || ''), args.connection, args.planDir) }
        }
        if (op === 'cancel') {
          for (const child of threads.get(String(args.thread))?.children ?? []) child.kill('SIGTERM')
          return { ok: true, value: true }
        }
        if (op === 'show') {
          const th = threads.get(String(args.thread))
          if (!th) {
            return {
              ok: true,
              value: {
                thread: { threadId: String(args.thread), status: 'failed', latestRunId: null, activeRunId: null, runCount: 0 },
                messages: [],
              },
            }
          }
          return {
            ok: true,
            value: {
              thread: {
                threadId: th.id,
                status: th.status,
                latestRunId: th.latestRunId,
                activeRunId: th.activeRunId,
                runCount: th.runs,
              },
              messages: th.messages.slice(-(args.messages || 12)),
            },
          }
        }
        return { ok: false, error: 'Unknown operation ' + op }
      } catch (e) {
        return { ok: false, error: e?.message || String(e) }
      }
    },
    close() {
      setup?.abort()
      for (const th of threads.values()) for (const child of th.children ?? []) {
        try {
          child.kill('SIGTERM')
        } catch {
          /* already exited */
        }
      }
      threads.clear()
    },
  }
}

module.exports = {
  createAgentBridge,
  parseCodexOutput,
  parseCodexModelList,
  parseCodexModelsCache,
  parseClaudeInitModels,
  parseAntigravitySessionModels,
}
