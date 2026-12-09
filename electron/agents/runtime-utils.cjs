// Shared runtime safeguards for all agent adapters (Claude, Codex, Antigravity ACP):
// - Pinned SDK & CLI minimum/feature versions
// - Raw per-thread NDJSON event logs in .codeboard/logs/<threadId>.ndjson
// - One process group per thread, killed as a group on Stop
// - Always-drained stderr ring buffer with secret redaction & exit-status grace
// - Quiet / exit watchdog paused during pending approval/question requests
// - 50ms text/reasoning delta coalescer & unified diff line counter
const { spawn, execFile } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const PINNED_VERSIONS = {
  claudeAgentSdk: '0.3.337',
  claudeCliMin: '2.1.280',
  codexCliMin: '0.156.0',
  codexKeepsContextMin: '0.171.0',
  antigravityMin: '1.4.0',
  antigravitySteerMin: '1.5.0',
  antigravityFullModelsMin: '1.5.1',
}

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

// ─── Raw NDJSON Thread Logger (.codeboard/logs/<threadId>.ndjson) ────────────

function logFilePathFor(planDir, cardThreadId) {
  const safeId = SAFE_LOG_ID.test(String(cardThreadId || '')) ? String(cardThreadId) : 'thread-' + Date.now()
  if (planDir && fs.existsSync(planDir)) {
    return path.join(path.resolve(planDir), '.codeboard', 'logs', `${safeId}.ndjson`)
  }
  return path.join(os.tmpdir(), 'codeboard-logs', `${safeId}.ndjson`)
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
        fs.appendFile(filePath, line + '\n', () => {})
      } catch {
        /* non-fatal logging failure */
      }
    },
  }
}

// ─── Process Group Spawn & Teardown ──────────────────────────────────────────

function spawnInProcessGroup(command, args, opts = {}) {
  const isWin = process.platform === 'win32'
  return spawn(command, args, {
    ...opts,
    shell: false,
    detached: !isWin,
    ...(isWin ? { windowsHide: true } : {}),
  })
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

function createTurnWatchdog({ quietMs = DEFAULT_QUIET_WATCHDOG_MS, onTimeout }) {
  let timer = null
  let paused = false
  let stopped = false

  const arm = () => {
    if (timer) clearTimeout(timer)
    timer = null
    if (stopped || paused || quietMs <= 0) return
    timer = setTimeout(() => {
      if (stopped || paused) return
      stopped = true
      onTimeout?.(new Error(`Agent stopped responding after ${Math.round(quietMs / 1000)}s of inactivity.`))
    }, quietMs)
    timer.unref?.()
  }

  arm()
  return {
    touch() {
      if (!stopped && !paused) arm()
    },
    pause() {
      paused = true
      if (timer) clearTimeout(timer)
      timer = null
    },
    resume() {
      if (stopped) return
      paused = false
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
  DEFAULT_QUIET_WATCHDOG_MS,
  EXIT_STATUS_GRACE_MS,
  STDERR_DRAIN_MS,
  parseSemver,
  gteSemver,
  validCwd,
  logFilePathFor,
  createThreadLogger,
  spawnInProcessGroup,
  killProcessGroup,
  stripAnsi,
  redactSensitive,
  attachStderrTail,
  createTurnWatchdog,
  createDeltaCoalescer,
  countPatchStats,
  truncateHead,
  truncateTail,
}
