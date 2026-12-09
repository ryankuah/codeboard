// Direct agent runner for Codex and Claude Code.
// Replaces the T3 Code bridge: spawns the selected local agent CLI per turn,
// applying the globally active connection & model to all planner chats.
const { spawn, execFile } = require('node:child_process')
const exec = require('node:util').promisify(execFile)
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createClaudeRuntime } = require('./agents/claude.cjs')
const { createCodexAppServerRuntime } = require('./agents/codex.cjs')
const { createAcpRuntime } = require('./agents/acp.cjs')
const { parseSemver, gteSemver, PINNED_VERSIONS } = require('./agents/runtime-utils.cjs')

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
      { id: 'opus', name: 'Opus', isDefault: true },
      { id: 'sonnet', name: 'Sonnet' },
      { id: 'haiku', name: 'Haiku' },
    ],
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    binaries: ['agy', 'antigravity'],
    fallbackModels: [],
  },
]

const PROBE_TIMEOUT_MS = 10_000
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

function resolveCommand(providerId, custom) {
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
  const defaultEntry = list.find((m) => m && typeof m.value === 'string' && m.value.trim().toLowerCase() === 'default')
  const defaultResolved = typeof defaultEntry?.resolvedModel === 'string' ? defaultEntry.resolvedModel.trim() : ''
  const entries = list.filter(
    (m) => m && typeof m.value === 'string' && m.value.trim() && m.value.trim().toLowerCase() !== 'default',
  )
  const hasResolvedMatch = Boolean(
    defaultResolved &&
      entries.some(
        (m) =>
          (typeof m.resolvedModel === 'string' && m.resolvedModel.trim() === defaultResolved) ||
          m.value.trim() === defaultResolved,
      ),
  )
  let pickedDefault = false
  const filtered = entries.map((m) => {
    const id = m.value.trim()
    const resolved = typeof m.resolvedModel === 'string' ? m.resolvedModel.trim() : ''
    const isDefault = hasResolvedMatch
      ? !pickedDefault && (resolved === defaultResolved || id === defaultResolved)
      : id === 'sonnet'
    if (isDefault) pickedDefault = true
    return {
      id,
      name: (typeof m.displayName === 'string' && m.displayName.trim()) || id,
      isDefault,
    }
  })
  return normalizeModelOptions(filtered)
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
        [
          '--output-format',
          'stream-json',
          '--input-format',
          'stream-json',
          '--verbose',
          '--permission-mode',
          'default',
          '--setting-sources',
          'user',
          '--strict-mcp-config',
          '--no-session-persistence',
        ],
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

function providerStatus(p, bin, catalog, extra = {}) {
  const modelOptions = catalog.length ? catalog : p.fallbackModels
  const preferred = modelOptions.find((model) => model.isDefault) ?? modelOptions[0]
  const installed = Boolean(bin)
  const defaultStatusKey = !installed ? 'warning' : extra.signedIn === false ? 'warning' : extra.signedIn === true ? 'ready' : 'neutral'
  const defaultDetail = !installed
    ? `CLI (${p.binaries[0]}) not found on PATH`
    : extra.signedIn === true
      ? 'Authenticated'
      : extra.signedIn === false
        ? 'Not signed in'
        : p.id === 'antigravity'
          ? 'Installed · uses existing agy login'
          : 'Installed'
  return {
    id: p.id,
    label: p.label,
    installed,
    command: bin || p.binaries[0],
    version: extra.version,
    signedIn: extra.signedIn,
    accountLabel: extra.accountLabel,
    statusKey: extra.statusKey || defaultStatusKey,
    statusDetail: extra.statusDetail || defaultDetail,
    capabilities: extra.capabilities || {
      nativeFork: p.id === 'claude' || p.id === 'codex',
      midTurnSteer: p.id === 'claude',
      fullModelCatalog: true,
    },
    defaultModel: preferred?.id || '',
    models: modelOptions.map((m) => m.id),
    modelOptions,
    live: catalog.length > 0,
  }
}

// Safe to call on every launch. Only inspect executable paths and the local model cache.
function detectProviders() {
  return PROVIDERS.map((p) => {
    const bin = findBinary(p.binaries)
    return providerStatus(p, bin, p.id === 'codex' ? readCodexModelsCache(buildEnv()) : [])
  })
}

async function probeCliVersion(bin, env) {
  try {
    const res = await exec(bin, ['--version'], {
      env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      cwd: os.tmpdir(),
      timeout: 5000,
    })
    const out = `${res.stdout || ''} ${res.stderr || ''}`.trim()
    const parsed = parseSemver(out)
    return parsed?.raw || out.split(/\r?\n/)[0]?.slice(0, 40) || undefined
  } catch {
    return undefined
  }
}

async function probeProviderLiveStatus(p, customCommand) {
  const env = buildEnv()
  const bin = customCommand && customCommand.trim() ? findBinary([customCommand.trim()]) || '' : findBinary(p.binaries)
  if (!bin) {
    return providerStatus(p, '', [], { statusKey: 'warning', statusDetail: `CLI (${p.binaries[0]}) not found` })
  }
  const version = await probeCliVersion(bin, env)
  const verObj = parseSemver(version || '')
  let signedIn
  let statusDetail
  let capabilities = {
    nativeFork: p.id === 'claude' || p.id === 'codex',
    midTurnSteer: p.id === 'claude',
    fullModelCatalog: true,
  }

  if (p.id === 'codex') {
    if (env.CODEX_API_KEY) {
      signedIn = true
      statusDetail = 'API key configured'
    } else {
      try {
        await exec(bin, ['login', 'status'], { env, cwd: os.tmpdir(), timeout: 5000 })
        signedIn = true
        statusDetail = 'Authenticated'
      } catch {
        signedIn = false
        statusDetail = 'Not signed in'
      }
    }
    const catalog = readCodexModelsCache(env)
    return providerStatus(p, bin, catalog, { version, signedIn, statusDetail, capabilities })
  }

  if (p.id === 'claude') {
    if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.CLAUDE_CODE_OAUTH_TOKEN) {
      signedIn = true
      statusDetail = 'API key / token configured'
    } else {
      try {
        const res = await exec(bin, ['auth', 'status'], { env, cwd: os.tmpdir(), timeout: 5000 })
        const st = JSON.parse(res.stdout || '{}')
        signedIn = Boolean(st.loggedIn)
        statusDetail = signedIn ? (st.email ? `Signed in as ${st.email}` : 'Authenticated') : 'Not signed in'
      } catch {
        signedIn = false
        statusDetail = 'Not signed in'
      }
    }
    return providerStatus(p, bin, [], { version, signedIn, statusDetail, capabilities })
  }

  // Antigravity (`agy acp`): passive check only (expects agy installed & signed in already)
  capabilities = {
    midTurnSteer: verObj ? gteSemver(verObj, PINNED_VERSIONS.antigravitySteerMin) : false,
    fullModelCatalog: verObj ? gteSemver(verObj, PINNED_VERSIONS.antigravityFullModelsMin) : false,
    nativeFork: false,
  }
  statusDetail = version
    ? capabilities.midTurnSteer
      ? 'Ready · mid-turn steering'
      : 'Ready · queued turns (1.4)'
    : 'Installed · uses existing agy login'
  return providerStatus(p, bin, [], {
    version,
    signedIn: true,
    statusKey: 'ready',
    statusDetail,
    capabilities,
  })
}

async function ensureCliLogin(provider, bin, env, signal) {
  if (provider === 'antigravity') return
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

async function discoverAntigravityModels(bin, env, signal) {
  return new Promise((resolve) => {
    let settled = false
    let child
    const done = (models) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child?.kill('SIGTERM') } catch { /* ignore */ }
      resolve(normalizeModelOptions(models))
    }
    try {
      child = spawn(bin, ['acp'], {
        env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', PYTHONUNBUFFERED: '1' },
        signal,
        cwd: os.tmpdir(),
        stdio: ['pipe', 'pipe', 'pipe'],
      })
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
          if (msg.id === 1 && msg.result) {
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: os.tmpdir(), mcpServers: [] } }) + '\n')
          } else if (msg.id === 2 && msg.result) {
            const opts = Array.isArray(msg.result.configOptions) ? msg.result.configOptions : []
            const modelOpt = opts.find((o) => o.id === 'model' || o.category === 'model')
            const list = Array.isArray(modelOpt?.options)
              ? modelOpt.options.map((m) => ({
                  id: String(m.value || m.id || ''),
                  name: String(m.name || m.label || m.value || ''),
                  isDefault: modelOpt.currentValue === (m.value || m.id),
                }))
              : []
            done(list)
            return
          }
        } catch { /* ignore */ }
      }
    })
    child.on('error', () => done([]))
    child.on('close', () => done([]))
    try {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: 2,
            clientInfo: { name: 'codeboard', title: 'Codeboard', version: '0.4.0' },
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          },
        }) + '\n',
      )
    } catch {
      done([])
    }
  })
}

async function connectProvider(connection, signal) {
  const p = PROVIDERS.find((p) => p.id === connection?.provider)
  if (!p) throw new Error('Choose a provider to connect.')
  const env = buildEnv()
  const bin = resolveCommand(p.id, connection.command)
  await ensureCliLogin(p.id, bin, env, signal)
  signal.throwIfAborted()
  const models =
    p.id === 'codex'
      ? await discoverCodexModels(bin, env, signal)
      : p.id === 'claude'
        ? await discoverClaudeModels(bin, env, signal)
        : await discoverAntigravityModels(bin, env, signal)
  signal.throwIfAborted()
  const version = p.id === 'antigravity' ? await probeCliVersion(bin, env) : undefined
  return providerStatus(p, bin, models, { signedIn: true, version })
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
  const candidates = [trimmed, ...trimmed.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).reverse()]
  for (const raw of candidates) {
    if (!raw) continue
    try {
      const data = JSON.parse(raw)
      if (data && typeof data === 'object' && ('result' in data || 'session_id' in data || 'is_error' in data)) {
        return {
          sessionId: typeof data.session_id === 'string' ? data.session_id : '',
          text: typeof data.result === 'string' ? data.result.trim() : trimmed,
          error: data.is_error ? String(data.result || 'Claude Code returned an error') : '',
        }
      }
    } catch {
      /* keep looking */
    }
  }
  return { sessionId: '', text: trimmed, error: '' }
}

function runCli({ provider, model, effort, command, message, planDir, sessionId, children, readOnly = false, extraDirs = [], mcpConfig = null }) {
  const workDir = planDir && fs.existsSync(planDir) ? planDir : os.tmpdir()
  if (!readOnly && (!planDir || !fs.existsSync(planDir))) return Promise.reject(new Error('Planner folder is unavailable'))
  const env = buildEnv()
  if (mcpConfig?.token) env.CODEBOARD_MCP_TOKEN = mcpConfig.token
  const cleanModel = model && model.trim() && model.trim() !== 'default' ? model.trim() : ''
  const cleanEffort = typeof effort === 'string' && /^(low|medium|high|xhigh|max)$/i.test(effort.trim()) ? effort.trim().toLowerCase() : ''
  const dirs = [...new Set([planDir, ...(Array.isArray(extraDirs) ? extraDirs : [])].filter((d) => typeof d === 'string' && d && fs.existsSync(d)))]

  return new Promise((resolve, reject) => {
    let bin
    try {
      bin = resolveCommand(provider, command)
    } catch (e) {
      reject(e)
      return
    }
    let args = []

    if (provider === 'codex') {
      const sandbox = readOnly ? 'read-only' : 'workspace-write'
      const codexEffort = cleanEffort === 'max' ? 'xhigh' : cleanEffort
      const mcpArgs = mcpConfig?.url
        ? [
            '-c',
            `mcp_servers.codeboard.url=${JSON.stringify(mcpConfig.url)}`,
            '-c',
            'mcp_servers.codeboard.bearer_token_env_var="CODEBOARD_MCP_TOKEN"',
          ]
        : []
      if (sessionId) {
        args = [
          'exec',
          'resume',
          '--json',
          '--skip-git-repo-check',
          '-c',
          `sandbox_mode="${sandbox}"`,
          ...(codexEffort ? ['-c', `model_reasoning_effort="${codexEffort}"`] : []),
          ...(!readOnly && planDir ? ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([planDir])}`] : []),
          ...mcpArgs,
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
          sandbox,
          ...(codexEffort ? ['-c', `model_reasoning_effort="${codexEffort}"`] : []),
          ...mcpArgs,
          ...dirs.flatMap((d) => ['--add-dir', d]),
          ...(cleanModel ? ['-m', cleanModel] : []),
          '-',
        ]
      }
    } else if (provider === 'claude') {
      const claudeEffort = cleanEffort === 'xhigh' ? 'max' : cleanEffort
      const mcpTools = mcpConfig ? ',mcp__codeboard__*' : ''
      const allowed = readOnly ? `Read,Glob,Grep${mcpTools}` : `Read,Glob,Grep,Edit,Write,NotebookEdit,Bash${mcpTools}`
      args = [
        '-p',
        '--output-format',
        'json',
        '--permission-mode',
        readOnly ? 'dontAsk' : 'acceptEdits',
        '--allowedTools',
        allowed,
        ...(readOnly ? ['--disallowedTools', 'Edit,Write,Bash,NotebookEdit'] : []),
        ...(mcpConfig?.claudeMcpConfigJson ? ['--mcp-config', mcpConfig.claudeMcpConfigJson] : []),
        ...dirs.flatMap((d) => ['--add-dir', d]),
        ...(cleanModel ? ['--model', cleanModel] : []),
        ...(claudeEffort ? ['--effort', claudeEffort] : []),
        ...(sessionId ? ['--resume', sessionId] : []),
      ]
    } else {
      reject(new Error('Unknown provider: ' + provider))
      return
    }

    const child = spawn(bin, args, { cwd: workDir, env, stdio: ['pipe', 'pipe', 'pipe'] })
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
    })
    child.stdin.end(message)
  })
}

function createAgentBridge({ getMcpConfig, emitAgentEvent } = {}) {
  const threads = new Map()
  let setup
  const claudeRuntime = createClaudeRuntime({ resolveCommand, envForCli: buildEnv })
  const codexRuntime = createCodexAppServerRuntime({ resolveCommand, envForCli: buildEnv })
  const acpRuntime = createAcpRuntime({ resolveCommand, envForCli: buildEnv, providerId: 'antigravity', defaultArgs: ['acp'] })

  const runtimeFor = (provider) => {
    if (provider === 'claude') return claudeRuntime
    if (provider === 'antigravity') return acpRuntime
    return codexRuntime
  }

  // Finished threads are read once by the renderer; drop them after a while so the map stays small.
  const evict = () => {
    const cutoff = Date.now() - 20 * 60 * 1000
    for (const [id, th] of threads) {
      if (th.status !== 'running' && (th.finishedAt ?? 0) < cutoff) threads.delete(id)
    }
  }

  const normalizeDevice = (d) =>
    d && typeof d.id === 'string' && (d.platform === 'ios' || d.platform === 'android')
      ? { id: d.id, platform: d.platform, name: typeof d.name === 'string' ? d.name : '' }
      : null

  const startTurn = (th, message, connection, planDir, opts = {}) => {
    if (!PROVIDERS.some(p => p.id === connection?.provider)) throw new Error('Add an agent connection first.')
    const conn = connection
    // Switching provider mid-thread starts a fresh session on the new provider.
    if (th.provider && th.provider !== conn.provider) th.sessionId = ''
    th.provider = conn.provider
    if (planDir !== undefined && planDir !== th.planDir) th.sessionId = ''
    if (planDir !== undefined) th.planDir = planDir
    if (opts.readOnly !== undefined) th.readOnly = Boolean(opts.readOnly)
    if (opts.projectId) th.projectId = opts.projectId
    if (opts.cardThreadId) th.cardThreadId = opts.cardThreadId
    // The device the thread drives through agent-device (latest device card referenced in the thread).
    if (opts.device !== undefined) th.device = normalizeDevice(opts.device)

    const ordinal = ++th.runs
    const runId = `run:thread:${th.id}:ordinal:${ordinal}`
    th.latestRunId = runId
    th.activeRunId = runId
    th.status = 'running'
    th.cancelled = false
    th.messages.push({ role: 'user', runId, text: message })

    const abortController = new AbortController()
    th.abortController = abortController
    const mcpConfig = getMcpConfig?.({
      projectId: th.projectId || '',
      threadId: th.cardThreadId || '',
      codebasePath: th.planDir || '',
      device: th.device || null,
    }) ?? null

    runtimeFor(conn.provider)
      .runTurn({
        message,
        planDir: th.planDir,
        cardThreadId: th.cardThreadId || th.id,
        sessionId: th.sessionId,
        model: conn.model || '',
        effort: conn.effort || '',
        readOnly: Boolean(th.readOnly),
        command: conn.command || '',
        mcpConfig,
        signal: abortController.signal,
        onItem: (item, mode) => {
          if (th.activeRunId !== runId) return
          emitAgentEvent?.({
            type: 'item',
            threadId: th.id,
            runId,
            item,
            mode: mode || 'upsert',
          })
        },
        onUsage: (usage, model) => {
          if (th.activeRunId !== runId) return
          emitAgentEvent?.({
            type: 'usage',
            threadId: th.id,
            runId,
            usage,
            model,
          })
        },
        onDelta: (delta) => {
          if (th.activeRunId !== runId) return
          emitAgentEvent?.({
            type: 'delta',
            threadId: th.id,
            runId,
            delta,
          })
        },
        onFileChange: (file) => {
          if (th.activeRunId !== runId) return
          emitAgentEvent?.({
            type: 'file_change',
            threadId: th.id,
            runId,
            file,
          })
        },
      })
      .then((res) => {
        if (res.sessionId) th.sessionId = res.sessionId
        th.messages.push({ role: 'assistant', runId, text: res.text })
        th.activeRunId = null
        th.abortController = null
        th.status = 'completed'
        th.finishedAt = Date.now()
        emitAgentEvent?.({
          type: 'completed',
          threadId: th.id,
          runId,
          text: res.text,
          sessionId: th.sessionId || undefined,
          provider: conn.provider,
          model: res.model || conn.model || undefined,
          providerMessageId: res.providerMessageId,
          providerTurnId: res.providerTurnId,
          changedFiles: res.changedFiles || [],
          usage: res.usage,
          finishedAt: th.finishedAt,
        })
      })
      .catch((err) => {
        const cancelled = th.cancelled || err?.code === 'ABORTED'
        th.messages.push({ role: 'assistant', runId, text: err?.message || String(err) })
        th.activeRunId = null
        th.abortController = null
        th.status = cancelled ? 'interrupted' : 'failed'
        th.finishedAt = Date.now()
        emitAgentEvent?.({
          type: cancelled ? 'cancelled' : 'failed',
          threadId: th.id,
          runId,
          error: err?.message || String(err),
          sessionId: th.sessionId || undefined,
        })
      })

    return { threadId: th.id, runId }
  }

  return {
    async handle(op, args = {}) {
      try {
        if (op === 'detect') {
          return { ok: true, value: { mode: 'live', providers: detectProviders() } }
        }
        if (op === 'probe') {
          const overrides = args.commands && typeof args.commands === 'object' ? args.commands : {}
          const probed = await Promise.all(PROVIDERS.map((p) => probeProviderLiveStatus(p, overrides[p.id])))
          return { ok: true, value: { mode: 'live', providers: probed } }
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
        if (op === 'respondRequest') {
          const reqId = String(args.requestId || '')
          const ok =
            claudeRuntime.respondRequest(reqId, args) ||
            codexRuntime.respondRequest(reqId, args) ||
            acpRuntime.respondRequest(reqId, args)
          return { ok: true, value: ok }
        }
        if (op === 'fork') {
          const conn = args.connection
          const provider = args.provider || conn?.provider
          if (!PROVIDERS.some(p => p.id === provider)) throw new Error('Unknown provider for fork.')
          const mcpConfig = getMcpConfig?.({
            projectId: String(args.projectId || ''),
            threadId: String(args.cardThreadId || ''),
            codebasePath: String(args.planDir || ''),
          }) ?? null
          const res = await runtimeFor(provider).fork({
            sessionId: String(args.sessionId || ''),
            upToMessageId: args.upToMessageId ? String(args.upToMessageId) : undefined,
            lastTurnId: args.lastTurnId ? String(args.lastTurnId) : undefined,
            planDir: String(args.planDir || ''),
            cardThreadId: String(args.cardThreadId || ''),
            readOnly: Boolean(args.readOnly),
            model: conn?.model || '',
            command: conn?.command || '',
            mcpConfig,
          })
          return { ok: true, value: { sessionId: res.sessionId, provider } }
        }
        if (op === 'start') {
          evict()
          const id = 'th-' + crypto.randomUUID().slice(0, 8)
          const th = {
            id,
            planDir: String(args.planDir || ''),
            readOnly: Boolean(args.readOnly),
            projectId: String(args.projectId || ''),
            cardThreadId: String(args.cardThreadId || ''),
            provider: args.provider ? String(args.provider) : '',
            sessionId: typeof args.sessionId === 'string' ? args.sessionId : '',
            runs: 0,
            messages: [],
            status: 'running',
            activeRunId: null,
            latestRunId: null,
            abortController: null,
          }
          threads.set(id, th)
          return {
            ok: true,
            value: startTurn(th, String(args.message || ''), args.connection, th.planDir, {
              readOnly: th.readOnly,
              projectId: th.projectId,
              cardThreadId: th.cardThreadId,
              device: args.device,
            }),
          }
        }
        if (op === 'send') {
          let th = threads.get(String(args.thread))
          // After an app restart, recreate the in-memory thread entry transparently.
          if (!th) {
            const id = String(args.thread || 'th-' + crypto.randomUUID().slice(0, 8))
            th = {
              id,
              planDir: String(args.planDir || ''),
              readOnly: Boolean(args.readOnly),
              projectId: String(args.projectId || ''),
              cardThreadId: String(args.cardThreadId || ''),
              provider: args.provider ? String(args.provider) : '',
              // The provider session saved with the thread, so the chat carries on after a restart.
              sessionId: typeof args.sessionId === 'string' ? args.sessionId : '',
              runs: Number(args.runs || 0),
              messages: [],
              status: 'idle',
              activeRunId: null,
              latestRunId: null,
              abortController: null,
            }
            threads.set(id, th)
          }
          return {
            ok: true,
            value: startTurn(th, String(args.message || ''), args.connection, args.planDir, {
              readOnly: args.readOnly,
              projectId: args.projectId ? String(args.projectId) : th.projectId,
              cardThreadId: args.cardThreadId ? String(args.cardThreadId) : th.cardThreadId,
              device: args.device,
            }),
          }
        }
        if (op === 'cancel') {
          const th = threads.get(String(args.thread))
          if (th) {
            th.cancelled = true
            try {
              th.abortController?.abort()
            } catch {
              /* ignore */
            }
          }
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
                sessionId: th.sessionId || undefined,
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
      for (const th of threads.values()) {
        try {
          th.abortController?.abort()
        } catch {
          /* ignore */
        }
      }
      threads.clear()
      claudeRuntime.close()
      codexRuntime.close()
      acpRuntime.close()
    },
  }
}

module.exports = {
  createAgentBridge,
  parseCodexOutput,
  parseCodexModelList,
  parseCodexModelsCache,
  parseClaudeInitModels,
  parseClaudeOutput,
}
