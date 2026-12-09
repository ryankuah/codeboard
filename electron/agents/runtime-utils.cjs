// Shared runtime safeguards for all agent adapters (Claude, Codex, Antigravity ACP):
// - Antigravity feature versions (mid-turn steering, full model catalog)
// - Raw per-thread NDJSON event logs in .codeboard/logs/<threadId>.ndjson
// - One process group per thread, killed as a group on Stop
// - Always-drained stderr ring buffer with secret redaction & exit-status grace
// - Quiet watchdog paused while approval/question requests are pending
// - Pending user requests, line-delimited JSON-RPC client, 50ms text/reasoning delta coalescer & diff line counter
const { spawn, execFile } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const PINNED_VERSIONS = {
  antigravitySteerMin: '1.5.0',
  antigravityFullModelsMin: '1.5.1',
}

// Sent as clientInfo.version in the Codex and ACP handshakes.
const CLIENT_VERSION = require('../../package.json').version

const DEFAULT_QUIET_WATCHDOG_MS = 3 * 60 * 1000
const EXIT_STATUS_GRACE_MS = 250
const STDERR_DRAIN_MS = 250
const SAFE_LOG_ID = /^[\w-]{1,80}$/

function parseSemver(raw) {
  if (typeof raw !== 'string') return null
  const m = /(?:^|[^\d])(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/i.exec(raw.trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), raw: `${m[1]}.${m[2]}.${m[3]}` }
}

function gteSemver(versionStr, targetStr) {
  const a = typeof versionStr === 'object' && versionStr ? versionStr : parseSemver(versionStr)
  const b = typeof targetStr === 'object' && targetStr ? targetStr : parseSemver(targetStr)
  if (!a || !b) return false
  if (a.major !== b.major) return a.major > b.major
  if (a.minor !== b.minor) return a.minor > b.minor
  return a.patch >= b.patch
}

function validCwd(planDir) {
  return planDir && fs.existsSync(planDir) ? planDir : os.homedir()
}

/** The model id to pass to a provider, or undefined to let it use its own default. */
function cleanModelId(model) {
  const id = typeof model === 'string' ? model.trim() : ''
  return id && id !== 'default' ? id : undefined
}

/** Identifies the MCP server set a session was started with (names + env, e.g. the pinned device). */
function mcpServersKey(mcpConfig) {
  const servers = [
    ...(mcpConfig?.url && mcpConfig?.token ? [['codeboard', null]] : []),
    ...(mcpConfig?.extraServers || []).map((s) => [s.name, s.env || null]),
  ]
  return JSON.stringify(servers.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

/** The error a turn rejects with when it was stopped (agent.cjs reports it as cancelled). */
function abortedError() {
  const e = new Error('Interrupted')
  e.code = 'ABORTED'
  return e
}

// ─── Raw NDJSON Thread Logger (.codeboard/logs/<threadId>.ndjson) ────────────

function logFilePathFor(planDir, cardThreadId) {
  const safeId = SAFE_LOG_ID.test(String(cardThreadId || '')) ? String(cardThreadId) : 'thread-' + Date.now()
  if (planDir && fs.existsSync(planDir)) {
    return path.join(path.resolve(planDir), '.codeboard', 'logs', `${safeId}.ndjson`)
  }
  return path.join(os.tmpdir(), 'codeboard-logs', `${safeId}.ndjson`)
}

// One append in flight per file, so lines stay in order and bursts of stream events go out as one write.
const logQueues = new Map() // filePath -> pending lines

function appendLogLine(filePath, line) {
  const queued = logQueues.get(filePath)
  if (queued) {
    queued.push(line)
    return
  }
  logQueues.set(filePath, [line])
  const drain = () => {
    const lines = logQueues.get(filePath)
    if (!lines?.length) {
      logQueues.delete(filePath)
      return
    }
    logQueues.set(filePath, [])
    fs.appendFile(filePath, lines.join(''), drain)
  }
  drain()
}

function createThreadLogger(planDir, cardThreadId, provider) {
  const filePath = logFilePathFor(planDir, cardThreadId)
  let dirReady = false
  const ensureDir = () => {
    if (dirReady) return true
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      dirReady = true
      return true
    } catch {
      return false
    }
  }
  return {
    filePath,
    write(direction, payload) {
      if (!ensureDir()) return
      try {
        const line = JSON.stringify({
          ts: Date.now(),
          provider,
          dir: direction,
          payload,
        })
        appendLogLine(filePath, line + '\n')
      } catch {
        /* non-fatal logging failure */
      }
    },
  }
}

// ─── Process Group Spawn & Teardown ──────────────────────────────────────────

function spawnInProcessGroup(command, args, opts = {}) {
  const isWin = process.platform === 'win32'
  const child = spawn(command, args, {
    ...opts,
    shell: false,
    detached: !isWin,
    ...(isWin ? { windowsHide: true } : {}),
  })
  // A write racing the child's exit fails with EPIPE; exit handlers report the exit, so don't crash the app on it.
  child.stdin?.on('error', () => {})
  return child
}

function killProcessGroup(pid, graceMs = 2000) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {})
    return
  }
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      return
    }
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* already exited */
      }
    }
  }, graceMs)
  timer.unref?.()
}

// ─── Stderr Always-Drained Ring Buffer + Redaction ───────────────────────────

function stripAnsi(s) {
  return String(s || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
}

function redactSensitive(s) {
  return String(s || '')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{12,})/g, '[REDACTED]')
}

function attachStderrTail(stream, { maxBytes = 8192, onChunk } = {}) {
  let buf = ''
  let closed = false
  let waiters = []

  const done = () => {
    if (closed) return
    closed = true
    for (const r of waiters) r()
    waiters = []
  }

  if (!stream) {
    closed = true
  } else {
    stream.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      onChunk?.(text)
      buf += text
      if (buf.length > maxBytes) buf = buf.slice(-maxBytes)
    })
    stream.on('end', done)
    stream.on('close', done)
    stream.on('error', done)
  }

  return {
    read() {
      return redactSensitive(stripAnsi(buf)).trim()
    },
    excerpt(limit = 512) {
      const clean = redactSensitive(stripAnsi(buf)).trim()
      if (!clean) return ''
      const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      // Prefer the last explicit error/fatal/panic line before Rust backtrace notes.
      for (let i = lines.length - 1; i >= 0; i--) {
        if (/^(error|fatal|panic|thread '.*' panicked)/i.test(lines[i])) {
          return lines.slice(i, i + 2).join('\n').slice(0, limit)
        }
      }
      return lines.slice(-3).join('\n').slice(-limit)
    },
    awaitDrained(timeoutMs = STDERR_DRAIN_MS) {
      if (closed) return Promise.resolve()
      return new Promise((resolve) => {
        const t = setTimeout(resolve, timeoutMs)
        waiters.push(() => {
          clearTimeout(t)
          resolve()
        })
      })
    },
  }
}

// ─── Quiet / Exit Watchdog ───────────────────────────────────────────────────

// pause()/resume() nest: the watchdog stays paused until every pending request has been answered.
function createTurnWatchdog({ quietMs = DEFAULT_QUIET_WATCHDOG_MS, onTimeout }) {
  let timer = null
  let pauses = 0
  let stopped = false

  const arm = () => {
    if (timer) clearTimeout(timer)
    timer = null
    if (stopped || pauses || quietMs <= 0) return
    timer = setTimeout(() => {
      if (stopped || pauses) return
      stopped = true
      onTimeout?.(new Error(`Agent stopped responding after ${Math.round(quietMs / 1000)}s of inactivity.`))
    }, quietMs)
    timer.unref?.()
  }

  arm()
  return {
    touch() {
      if (!stopped && !pauses) arm()
    },
    pause() {
      pauses++
      if (timer) clearTimeout(timer)
      timer = null
    },
    resume() {
      if (stopped) return
      if (pauses > 0) pauses--
      arm()
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}

// ─── 50ms Text/Reasoning Delta Coalescer ─────────────────────────────────────

function createDeltaCoalescer(onFlush, intervalMs = 50) {
  const pending = new Map()
  let timer = null

  const flush = () => {
    if (timer) clearTimeout(timer)
    timer = null
    if (!pending.size) return
    const entries = [...pending.entries()]
    pending.clear()
    for (const [key, entry] of entries) {
      onFlush(key, entry)
    }
  }

  return {
    append(key, delta, meta) {
      if (!delta) return
      const cur = pending.get(key)
      if (cur) {
        cur.delta += delta
        if (meta) cur.meta = { ...cur.meta, ...meta }
      } else {
        // First chunk for this key emits on next tick / timer
        pending.set(key, { delta, meta: meta || {} })
      }
      if (!timer) {
        timer = setTimeout(flush, intervalMs)
        timer.unref?.()
      }
    },
    flushKey(key) {
      const entry = pending.get(key)
      if (!entry) return
      pending.delete(key)
      onFlush(key, entry)
    },
    flushAll() {
      flush()
    },
    dispose() {
      if (timer) clearTimeout(timer)
      timer = null
      pending.clear()
    },
  }
}

/** Coalesced streaming text/reasoning trace items, keyed by item id (the reply text is built from the text items). */
function createStreamCoalescer(onItem) {
  return createDeltaCoalescer((id, { delta, meta }) => {
    const item = meta.kind === 'reasoning' ? { id, kind: 'reasoning', title: 'Thinking', text: delta, streaming: true } : { id, kind: 'text', text: delta, streaming: true }
    onItem?.(item, 'append_text')
  })
}

// ─── Pending approval / question requests ────────────────────────────────────

const APPROVAL_OPTIONS = [
  { id: 'accept', label: 'Approve', decision: 'accept' },
  { id: 'acceptForSession', label: 'Always allow', decision: 'acceptForSession' },
  { id: 'decline', label: 'Decline', decision: 'decline' },
]

/** requestId -> entry ({ resolve, ...adapter fields }); resolve gets the user's response. */
function createPendingRequests() {
  const entries = new Map()
  /** Removes and returns the requests `match` picks, without answering them. */
  const take = (match) => {
    const out = []
    for (const [requestId, entry] of entries) {
      if (!match(entry)) continue
      entries.delete(requestId)
      out.push([requestId, entry])
    }
    return out
  }
  return {
    add(requestId, entry) {
      entries.set(requestId, entry)
    },
    /** Hands the user's response to a waiting request; false when it is no longer pending. */
    respond(requestId, response) {
      const entry = entries.get(requestId)
      if (!entry) return false
      entries.delete(requestId)
      entry.resolve(response)
      return true
    },
    take,
    /** Answers the requests `match` picks (all by default) as cancelled. */
    cancel(match = () => true) {
      for (const [, entry] of take(match)) entry.resolve({ decision: 'cancel', cancelled: true })
    },
  }
}

// ─── JSON-RPC 2.0 client over a line-delimited stream (Codex app-server, ACP) ─

// `write(obj, logger)` sends one message and throws when the process is gone. A timeoutMs of 0 waits as long as it takes.
function createJsonRpcClient({ label, write, timeoutMs = 120_000 }) {
  let nextId = 1
  const pending = new Map() // id -> { resolve, reject, timer }
  const message = (fields, params) => ({ jsonrpc: '2.0', ...fields, ...(params !== undefined ? { params } : {}) })
  return {
    request(method, params, { timeoutMs: ms = timeoutMs, logger } = {}) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        const timer =
          ms > 0
            ? setTimeout(() => {
                pending.delete(id)
                reject(new Error(`${label} RPC "${method}" timed out after ${Math.round(ms / 1000)}s`))
              }, ms)
            : null
        timer?.unref?.()
        pending.set(id, { resolve, reject, timer })
        try {
          write(message({ id, method }, params), logger)
        } catch (err) {
          clearTimeout(timer)
          pending.delete(id)
          reject(err)
        }
      })
    },
    notify(method, params, logger) {
      write(message({ method }, params), logger)
    },
    respond(id, result, logger) {
      try {
        write({ jsonrpc: '2.0', id, result }, logger)
      } catch {
        /* process already gone */
      }
    },
    respondError(id, code, errorMessage, logger) {
      try {
        write({ jsonrpc: '2.0', id, error: { code, message: errorMessage } }, logger)
      } catch {
        /* process already gone */
      }
    },
    /** Settles the request a response belongs to. False when msg is not a response. */
    handleResponse(msg) {
      if (msg.id === undefined || msg.method) return false
      const waiter = pending.get(msg.id)
      if (waiter) {
        clearTimeout(waiter.timer)
        pending.delete(msg.id)
        if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else waiter.resolve(msg.result)
      }
      return true
    },
    rejectAll(err) {
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer)
        waiter.reject(err)
      }
      pending.clear()
    },
  }
}

// ─── Diff Stats & Truncation Helpers ─────────────────────────────────────────

function countPatchStats(patch) {
  if (!patch || typeof patch !== 'string') return { additions: 0, deletions: 0 }
  let additions = 0
  let deletions = 0
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions }
}

function truncateHead(text, limit = 8000) {
  const s = String(text || '')
  return s.length <= limit ? s : s.slice(0, limit) + '\n[Truncated]'
}

function truncateTail(text, limit = 8000) {
  const s = String(text || '')
  return s.length <= limit ? s : '[Earlier output truncated]\n\n' + s.slice(-limit)
}

module.exports = {
  PINNED_VERSIONS,
  CLIENT_VERSION,
  EXIT_STATUS_GRACE_MS,
  APPROVAL_OPTIONS,
  parseSemver,
  gteSemver,
  validCwd,
  cleanModelId,
  mcpServersKey,
  abortedError,
  createThreadLogger,
  spawnInProcessGroup,
  killProcessGroup,
  redactSensitive,
  attachStderrTail,
  createTurnWatchdog,
  createDeltaCoalescer,
  createStreamCoalescer,
  createPendingRequests,
  createJsonRpcClient,
  countPatchStats,
  truncateHead,
  truncateTail,
}
