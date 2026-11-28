// Direct agent runner for Codex, Claude Code, and Google Antigravity.
// Replaces the T3 Code bridge: spawns the selected local agent CLI per turn,
// applying the globally active connection & model to all planner chats.
const { spawn } = require('node:child_process')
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

const FAKE_MODELS = {
  codex: [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', isDefault: true },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra' },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
  ],
  claude: [
    { id: 'sonnet', name: 'Sonnet 5.5', isDefault: true },
    { id: 'opus', name: 'Opus 5.5' },
    { id: 'haiku', name: 'Haiku 5.5' },
  ],
  antigravity: [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', isDefault: true },
    { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
  ],
}

const PROBE_TIMEOUT_MS = 8_000
const MODEL_CACHE_TTL_MS = 5 * 60_000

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
function discoverCodexModels(bin, env) {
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
      child = spawn(bin, ['app-server'], { env, stdio: ['pipe', 'pipe', 'pipe'] })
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
    child.on('error', () => done(models))
    child.on('close', () => done(models))

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'codeboard', title: 'Codeboard', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      },
    })
  })
}

/** Queries live models from Claude Code's local stream-json `initialize` handshake (no API turn). */
function discoverClaudeModels(bin, env) {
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
        { env, stdio: ['pipe', 'pipe', 'pipe'] },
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
  const args = rt.harness ? (process.platform === 'linux' ? ['--uid='] : []) : ['acp']
  const spawnEnv = {
    ...env,
    ...(rt.harness ? { ANTIGRAVITY_HARNESS_PATH: rt.harness } : {}),
    ...(rt.profileDir && !env.GEMINI_CLI_HOME ? { GEMINI_CLI_HOME: rt.profileDir } : {}),
  }
  return { args, env: spawnEnv }
}

/** Queries live models from Antigravity ACP (`initialize` -> `authenticate` -> `session/new`). */
function discoverAntigravityModels(rt, env) {
  if (!rt?.acp) return Promise.resolve([])
  return new Promise((resolve) => {
    let settled = false
    const done = (list) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      killQuietly(child)
      resolve(list)
    }

    const cfg = antigravitySpawnConfig(rt, env)
    let child
    try {
      child = spawn(rt.bin, cfg.args, { cwd: os.tmpdir(), env: cfg.env, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch {
      resolve([])
      return
    }

    const timer = setTimeout(() => done([]), PROBE_TIMEOUT_MS)
    let buf = ''
    const send = (obj) => {
      try {
        child.stdin.write(JSON.stringify(obj) + '\n')
      } catch {
        done([])
      }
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
            send({ jsonrpc: '2.0', id: 2, method: 'authenticate', params: { methodId: 'oauth-personal' } })
          } else if (msg.id === 2) {
            // Even if auth reports already authenticated or errors, still attempt session/new only when ok.
            if (msg.error) {
              done([])
              return
            }
            send({
              jsonrpc: '2.0',
              id: 3,
              method: 'session/new',
              params: { cwd: os.tmpdir(), mcpServers: [], _meta: { antigravity: { disabledTools: ['run_workflow'] } } },
            })
          } else if (msg.id === 3) {
            done(msg.error ? [] : parseAntigravitySessionModels(msg.result))
            return
          }
        } catch {
          /* ignore non-JSON line */
        }
      }
    })
    child.on('error', () => done([]))
    child.on('close', () => done([]))

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientInfo: { name: 'zed', version: '0.0.0' }, clientCapabilities: {} },
    })
  })
}

let cachedProviders = null
let cachedProvidersAt = 0

async function detectProviders(fakeMode, opts = {}) {
  if (fakeMode) {
    return PROVIDERS.map((p) => {
      const modelOptions = FAKE_MODELS[p.id] || []
      const def = modelOptions.find((m) => m.isDefault) || modelOptions[0]
      return {
        id: p.id,
        label: p.label,
        installed: true,
        command: p.binaries[0],
        defaultModel: def?.id || '',
        models: modelOptions.map((m) => m.id),
        modelOptions,
        live: true,
      }
    })
  }

  if (!opts.refresh && cachedProviders && Date.now() - cachedProvidersAt < MODEL_CACHE_TTL_MS) {
    return cachedProviders
  }

  const env = buildEnv()
  const results = await Promise.all(
    PROVIDERS.map(async (p) => {
      if (p.id === 'antigravity') {
        const rt = resolveAntigravityRuntime('')
        const discovered = rt ? await discoverAntigravityModels(rt, env) : []
        const modelOptions = discovered.length ? discovered : p.fallbackModels
        const def = modelOptions.find((m) => m.isDefault) || modelOptions[0]
        return {
          id: p.id,
          label: p.label,
          installed: Boolean(rt),
          command: rt?.bin || p.binaries[0],
          defaultModel: def?.id || '',
          models: modelOptions.map((m) => m.id),
          modelOptions,
          live: discovered.length > 0,
        }
      }
      const found = findBinary(p.binaries)
      let discovered = []
      if (found && p.id === 'codex') discovered = await discoverCodexModels(found, env)
      else if (found && p.id === 'claude') discovered = await discoverClaudeModels(found, env)
      const modelOptions = discovered.length ? discovered : p.fallbackModels
      const def = modelOptions.find((m) => m.isDefault) || modelOptions[0]
      return {
        id: p.id,
        label: p.label,
        installed: Boolean(found),
        command: found || p.binaries[0],
        defaultModel: def?.id || '',
        models: modelOptions.map((m) => m.id),
        modelOptions,
        live: discovered.length > 0,
      }
    }),
  )

  cachedProviders = results
  cachedProvidersAt = Date.now()
  return results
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

function runAntigravityAcp({ rt, model, message, cwd, sessionId, children, env }) {
  return new Promise((resolve, reject) => {
    const cfg = antigravitySpawnConfig(rt, env)
    const child = spawn(rt.bin, cfg.args, { cwd, env: cfg.env, stdio: ['pipe', 'pipe', 'pipe'] })
    children.add(child)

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
      children.delete(child)
      killQuietly(child)
      if (err) reject(err)
      else resolve(value)
    }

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
            result: pick ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } },
          })
          continue
        }
        if (msg.id !== undefined && inflight.has(msg.id)) {
          const { res, rej } = inflight.get(msg.id)
          inflight.delete(msg.id)
          if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)))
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
        await request('initialize', { protocolVersion: 1, clientInfo: { name: 'zed', version: '0.0.0' }, clientCapabilities: {} })
        await request('authenticate', { methodId: 'oauth-personal' })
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
          setup = await request('session/new', { cwd, mcpServers: [], _meta: sessionMeta })
          activeSessionId = String(setup?.sessionId || '')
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

function runCli({ provider, model, command, message, cwd, planDir, sessionId, children }) {
  const workdir = cwd && fs.existsSync(cwd) ? cwd : planDir && fs.existsSync(planDir) ? planDir : os.homedir()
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
      return runAntigravityAcp({ rt, model: cleanModel, message, cwd: workdir, sessionId, children, env })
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

    const child = spawn(bin, args, { cwd: workdir, env, stdio: ['pipe', 'pipe', 'pipe'] })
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
    child.on('close', (code) => {
      children.delete(child)
      if (provider === 'codex') {
        const out = parseCodexOutput(stdout)
        if (out.error) {
          reject(new Error(out.error))
          return
        }
        if (code !== 0) {
          const detail = (stderr || stdout).trim().split('\n').slice(-4).join(' ')
          reject(new Error(detail || `codex exited with status ${code}`))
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

// ─── Scripted in-memory runner for automated tests ──────────────────────────

function createFakeRunner() {
  const RUN_MS = Number(process.env.CODEBOARD_AGENT_RUN_MS || 450)
  const threads = new Map()
  const writePlan = (dir, rel, text) => {
    if (!dir) return
    const at = path.join(dir, rel)
    fs.mkdirSync(path.dirname(at), { recursive: true })
    fs.writeFileSync(at, text)
  }
  const readPlan = (dir, rel) => {
    const at = path.join(dir, rel)
    return fs.existsSync(at) ? fs.readFileSync(at, 'utf8') : ''
  }
  const addBullets = (text, heading, items) => {
    const lines = text.replace(/\r\n/g, '\n').split('\n')
    const re = new RegExp(`^##\\s+${heading}\\s*$`, 'i')
    const idx = lines.findIndex((l) => re.test(l.trim()))
    if (idx < 0) return text.trimEnd() + `\n\n## ${heading}\n\n` + items.map((x) => `- ${x}`).join('\n') + '\n'
    let end = idx + 1
    while (end < lines.length && !/^##\s+/.test(lines[end])) end++
    while (end > idx + 1 && !lines[end - 1].trim()) end--
    lines.splice(end, 0, ...items.map((x) => `- ${x}`))
    return lines.join('\n').replace(/\n*$/, '\n')
  }
  const trailer = (reply, fields) => [reply, ...fields.filter(Boolean)].join('\n')

  const planTurn = (message) => {
    const said = (/New message from the user:\n“([\s\S]*?)”\n/.exec(message) || [])[1] || ''
    const dir = (/The plan is the folder ([^\n]+)/.exec(message) || [])[1]?.trim()
    const payments = dir && readPlan(dir, 'payments/README.md') ? 'payments' : 'shared/payments'
    const create = /They asked for a new node(?: under (\S+) \()?/.exec(message)
    if (create) {
      const under = (create[1] || '').replace(/\/$/, '').replace(/^\.$/, '')
      const [title, ...rest] = said.split(':')
      const name = title.trim().split(/\s+/).slice(0, 4).join(' ')
      const id = (under ? under + '/' : '') + name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
      const notes = rest.join(':').trim() || said
      return {
        apply: () => writePlan(dir, id + '/README.md', '# ' + name + '\n\n- ' + notes + '\n'),
        reply: trailer(`Added ${name}${under ? ' under ' + under : ''}.`, ['@node ' + id]),
      }
    }
    if (/^replace stripe/i.test(said)) {
      return {
        reply: trailer('Payments are built on Stripe today; switching changes the whole checkout.', [
          '@node ' + payments,
          '@ask Checkout pays through Stripe. Replace it with PayPal?',
          '@option Keep Stripe',
          '@option Switch to PayPal',
        ]),
      }
    }
    if (/^switch to paypal/i.test(said)) {
      return {
        apply: () => {
          const cur = readPlan(dir, payments + '/README.md')
          const next =
            cur.replace(/^#\s+Payments/m, '# PayPal').replace(/Stripe client/i, 'PayPal client').trimEnd() +
            '\n\n## Decisions\n\n- Payment provider: PayPal (replaces Stripe — you chose it)\n'
          writePlan(dir, payments + '/README.md', next)
        },
        reply: trailer('Payments go through PayPal now.', ['@node ' + payments]),
      }
    }
    if (/\?$/.test(said) && !/^should we/i.test(said)) {
      return {
        reply: trailer('The cart total is computed in app/cart/total.ts.', ['@node checkout/cart']),
      }
    }
    if (/^should we/i.test(said)) {
      return {
        apply: () => {
          const cur = readPlan(dir, 'checkout/README.md')
          if (!cur.includes('Support more than one currency?')) {
            writePlan(dir, 'checkout/README.md', addBullets(cur, 'Open questions', ['Support more than one currency? — Detect from locale / Add a currency picker / Not yet']))
          }
        },
        reply: trailer('Stripe already handles other currencies and the cart stores one. I noted it as an open question on Checkout.', ['@node checkout']),
      }
    }
    if (/^(only|also)\b/i.test(said)) {
      return {
        apply: () => {
          const cur = readPlan(dir, 'checkout/README.md')
          writePlan(dir, 'checkout/README.md', addBullets(cur, 'Details', ['One gift card per order']))
        },
        reply: trailer('Noted one gift card per order on Checkout.', ['@node checkout']),
      }
    }
    if (/^break (.+?) into/i.test(said)) {
      return {
        apply: () => {
          const cur = readPlan(dir, 'checkout/README.md')
          const lines = cur.replace(/\r\n/g, '\n').split('\n')
          const moved = []
          const kept = []
          let inDetails = false
          for (const l of lines) {
            if (/^##\s+Details\s*$/i.test(l.trim())) inDetails = true
            else if (/^##\s+/.test(l.trim())) inDetails = false
            if (inDetails && /^\s*-\s+.*gift/i.test(l)) {
              moved.push(l.trim().replace(/^-\s+/, ''))
              continue
            }
            kept.push(l)
          }
          writePlan(dir, 'checkout/README.md', kept.join('\n'))
          writePlan(
            dir,
            'checkout/gift-cards/README.md',
            [
              '---',
              `uses: [${payments}]`,
              '---',
              '# Gift cards',
              '',
              'Redeem a gift card at checkout.',
              '',
              '## Details',
              '',
              ...moved.map((x) => `- ${x}`),
              '',
            ].join('\n'),
          )
        },
        reply: trailer('The gift card details belong together, so they are their own part now.', ['@node checkout']),
      }
    }
    if (/gift card/i.test(said)) {
      return {
        apply: () => {
          const cur = readPlan(dir, 'checkout/README.md')
          writePlan(
            dir,
            'checkout/README.md',
            addBullets(cur, 'Details', ['Shoppers can redeem a gift card on the payment step', 'The gift card balance shows before paying']),
          )
        },
        reply: trailer('Gift cards are part of checkout, so they go in its details for now.', ['@node checkout']),
      }
    }
    return { reply: trailer('Noted.', ['@node .']) }
  }

  const planRun = (message) => {
    const dirLine = /^The plan is the folder (.+)$/m.exec(message)?.[1]
    if (message.includes('Review one branch read-only.')) {
      const parent = /^Branch to split: (.+)$/m.exec(message)?.[1]
      const repo = message.includes('Inspect the repository,')
      const revised = /^User feedback: (.+)$/m.exec(message)?.[1]
      if (parent === '.' && repo) {
        return {
          reply: [
            'Catalog pages handle browsing, while checkout calls the payment service.',
            '@split Shopper journey',
            '@child Catalog\n@description Browse the prints available in the shop.',
            '@child Checkout\n@description Review the cart and place an order.',
            '@child Payments\n@description Authorize and record card payments.',
            ...(revised
              ? [
                  '@split By ownership',
                  '@child Storefront team\n@description Owns the catalog and shopping experience.',
                  '@child Payments team\n@description Maintains payment processing.',
                ]
              : [
                  '@split Code layers',
                  '@child Routes\n@description Handles requests for shop pages.',
                  '@child Data access\n@description Reads product and order records.',
                  '@child Integrations\n@description Connects checkout to outside services.',
                ]),
          ].join('\n'),
        }
      }
      if (parent === '.' && /recipe|meal/i.test(message)) {
        return {
          reply:
            'Meals and recipes can be planned separately.\n@split By capability\n@child Recipes\n@description Store ingredients and cooking instructions.\n@child Meal calendar\n@description Schedule recipes through the week.\n@split By journey\n@child Collect recipes\n@description Save recipes to the collection.\n@child Plan the week\n@description Choose meals for each day.',
        }
      }
      if (parent === '.' && !repo && !revised) return { reply: '@ask What are the main things someone would do with this project?' }
      if (parent === '.' && revised) {
        return {
          reply:
            '@split By activity\n' +
            revised
              .split(/,| and /)
              .map((name) => '@child ' + name.trim())
              .join('\n'),
        }
      }
      if (repo && parent === 'checkout') {
        return {
          reply:
            'The cart calculates totals before payment.\n@split Checkout steps\n@child Cart\n@description Review quantities and order totals.\n@child Payment\n@description Choose how to pay for the order.',
        }
      }
      if (repo && parent === 'catalog') {
        return {
          reply:
            'The catalog has listing and product routes.\n@split By screen\n@child Listing\n@description Browse the shop inventory.\n@child Product page\n@description See a print and its available sizes.',
        }
      }
      return { reply: 'This area can stand on its own.\n@leaf' }
    }
    if (message.includes('Write the reviewed tree.')) {
      const outline = message.split('Current tree (README path and exact title, in sibling order):\n')[1].split('\nThe plan is the folder')[0]
      const nodes = outline.split('\n').map((row) => {
        const [file, name] = row.split('\t')
        return { file, name, id: path.posix.dirname(file) }
      })
      return {
        apply: () => {
          for (const node of nodes) {
            const children = nodes.filter((n) => n !== node && path.posix.dirname(n.id) === node.id)
            const fm = []
            let body = node.name + '.'
            if (node.id === '.') {
              body = message.split('Project description from the user:\n')[1].split('\nCurrent tree')[0]
              if (nodes.some((n) => n.id === 'checkout')) body += '\n\n## Details\n\n- Sells art prints in three sizes'
            } else if (node.id === 'checkout') {
              if (nodes.some((n) => n.id === 'payments')) fm.push('uses: [payments]')
              body =
                'Cart to payment.\n\n## Details\n\n- Shipping address and method\n- Order confirmation email\n- Guests check out without signing in\n\n## Open questions\n\n- Do guests need an account to pay? — Yes / No'
            } else if (node.id === 'payments') {
              body = 'Stripe client.\n\n## Details\n\n- Card payments through Stripe Checkout'
            }
            if (children.length) fm.push('order: [' + children.map((n) => n.id).join(', ') + ']')
            writePlan(dirLine, node.file, (fm.length ? '---\n' + fm.join('\n') + '\n---\n' : '') + '# ' + node.name + '\n\n' + body + '\n')
          }
        },
        reply: 'Created the reviewed planner map.',
      }
    }
    return planTurn(message)
  }

  let lastConnection = null

  const queueRun = (th, message, connection) => {
    lastConnection = connection || null
    const ordinal = ++th.runs
    const runId = `run:thread:${th.id}:ordinal:${ordinal}`
    th.latestRunId = runId
    th.activeRunId = runId
    th.status = 'running'
    th.messages.push({ role: 'user', runId, text: message })
    const planned = planRun(message)
    setTimeout(() => {
      if (planned.apply) planned.apply()
      th.messages.push({ role: 'assistant', runId, text: planned.reply })
      th.activeRunId = null
      th.status = 'completed'
    }, RUN_MS)
    return { threadId: th.id, runId }
  }

  return {
    async handle(op, args = {}) {
      if (op === 'detect') return { ok: true, value: { mode: 'fake', providers: await detectProviders(true), lastConnection } }
      if (op === 'pickFolder') {
        const dir = process.env.CODEBOARD_FAKE_FOLDER || path.join(os.tmpdir(), 'sample-shop')
        fs.mkdirSync(dir, { recursive: true })
        return { ok: true, value: { folder: dir } }
      }
      if (op === 'start') {
        const id = 'th-' + crypto.randomUUID().slice(0, 8)
        const th = { id, runs: 0, messages: [], status: 'running', activeRunId: null, latestRunId: null }
        threads.set(id, th)
        return { ok: true, value: queueRun(th, String(args.message || ''), args.connection) }
      }
      if (op === 'send') {
        const th = threads.get(String(args.thread))
        if (!th) return { ok: false, error: 'Unknown thread ' + args.thread }
        return { ok: true, value: queueRun(th, String(args.message || ''), args.connection) }
      }
      if (op === 'show') {
        const th = threads.get(String(args.thread))
        if (!th) return { ok: false, error: 'Unknown thread ' + args.thread }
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
    },
    async close() {},
  }
}

// ─── Live runner ─────────────────────────────────────────────────────────────

function createAgentBridge(dialog) {
  const mode = process.env.CODEBOARD_AGENT || 'live'
  if (mode === 'fake') return createFakeRunner()

  const threads = new Map()
  const children = new Set()

  const startTurn = (th, message, connection, root, planDir) => {
    const conn = connection && connection.provider ? connection : { provider: 'codex', model: '' }
    // Switching provider mid-planner starts a fresh CLI session on the new provider.
    if (th.provider && th.provider !== conn.provider) th.sessionId = ''
    th.provider = conn.provider
    if (root !== undefined) th.root = root
    if (planDir !== undefined) th.planDir = planDir

    const ordinal = ++th.runs
    const runId = `run:thread:${th.id}:ordinal:${ordinal}`
    th.latestRunId = runId
    th.activeRunId = runId
    th.status = 'running'
    th.messages.push({ role: 'user', runId, text: message })

    runCli({
      provider: conn.provider,
      model: conn.model || '',
      command: conn.command || '',
      message,
      cwd: th.root,
      planDir: th.planDir,
      sessionId: th.sessionId,
      children,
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
          return { ok: true, value: { mode: 'live', providers: await detectProviders(false, { refresh: Boolean(args.refresh) }) } }
        }
        if (op === 'pickFolder') {
          const res = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
          if (res.canceled || !res.filePaths.length) return { ok: true, value: { folder: '' } }
          return { ok: true, value: { folder: res.filePaths[0] } }
        }
        if (op === 'start') {
          const id = 'th-' + crypto.randomUUID().slice(0, 8)
          const th = {
            id,
            root: String(args.root || ''),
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
          return { ok: true, value: startTurn(th, String(args.message || ''), args.connection, th.root, th.planDir) }
        }
        if (op === 'send') {
          let th = threads.get(String(args.thread))
          // After an app restart, recreate the in-memory thread entry transparently.
          if (!th) {
            const id = String(args.thread || 'th-' + crypto.randomUUID().slice(0, 8))
            th = {
              id,
              root: String(args.root || ''),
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
          return { ok: true, value: startTurn(th, String(args.message || ''), args.connection, args.root, args.planDir) }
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
    async close() {
      for (const child of children) {
        try {
          child.kill('SIGTERM')
        } catch {
          /* already exited */
        }
      }
      children.clear()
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
