// Persistent per-card terminal backend in the Electron main process.
// Sessions are keyed by cardId so running dev servers and scrollback survive sidebar collapse,
// pickup to viewport, and promotion onto the board.
const { BrowserWindow, ipcMain } = require('electron')
const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { StringDecoder } = require('node:string_decoder')

const MAX_OUTPUT_CHARS = 120_000
const SAFE_ID = /^[\w-]{1,80}$/

/** @type {Map<string, { cardId: string, cwd: string, running: boolean, command: string, exitCode: number | null, output: string, proc: import('node:child_process').ChildProcess | null, killedOnce: boolean }>} */
const sessions = new Map()

function broadcast(payload) {
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('terminal:event', payload)
    }
  } catch {
    /* ignore outside Electron */
  }
}

function validDir(dir) {
  if (typeof dir === 'string' && dir.trim()) {
    try {
      if (fs.statSync(dir.trim()).isDirectory()) return dir.trim()
    } catch {
      /* fallback */
    }
  }
  return os.homedir()
}

function snapshot(s) {
  return {
    cardId: s.cardId,
    cwd: s.cwd,
    running: s.running,
    command: s.command,
    exitCode: s.exitCode,
    output: s.output,
  }
}

function appendOutput(s, chunk) {
  if (!chunk) return
  s.output += chunk
  if (s.output.length > MAX_OUTPUT_CHARS) {
    s.output = s.output.slice(s.output.length - MAX_OUTPUT_CHARS)
  }
  broadcast({ type: 'output', cardId: s.cardId, chunk })
}

function emitState(s) {
  broadcast({
    type: 'state',
    cardId: s.cardId,
    cwd: s.cwd,
    running: s.running,
    command: s.command,
    exitCode: s.exitCode,
  })
}

function getOrCreate(cardId, cwd) {
  const id = String(cardId || '')
  if (!SAFE_ID.test(id)) throw new Error('Invalid terminal cardId')
  let s = sessions.get(id)
  if (!s) {
    s = {
      cardId: id,
      cwd: validDir(cwd),
      running: false,
      command: '',
      exitCode: null,
      output: '',
      proc: null,
      killedOnce: false,
    }
    sessions.set(id, s)
  } else if (cwd && !s.running && !s.output) {
    s.cwd = validDir(cwd)
  }
  return s
}

function killProcessTree(proc, signal) {
  if (!proc || !proc.pid || proc.exitCode !== null || proc.signalCode !== null) return
  try {
    if (process.platform !== 'win32') {
      process.kill(-proc.pid, signal)
    } else {
      proc.kill(signal)
    }
  } catch {
    try {
      proc.kill(signal)
    } catch {
      /* already dead */
    }
  }
}

const terminalOps = {
  ensure({ cardId, cwd }) {
    const s = getOrCreate(cardId, cwd)
    return snapshot(s)
  },

  read({ cardId }) {
    const id = String(cardId || '')
    const s = sessions.get(id)
    if (!s) return null
    return snapshot(s)
  },

  run({ cardId, command, cwd }) {
    const cmd = String(command ?? '').trim()
    if (!cmd) throw new Error('Command is empty')
    const s = getOrCreate(cardId, cwd)
    if (s.running && s.proc) {
      throw new Error('A command is already running. Stop it first (Ctrl+C).')
    }

    const token = crypto.randomBytes(6).toString('hex')
    const markerStart = `__CB_CWD_${token}__`
    const markerEnd = `__CB_END_${token}__`
    const isWin = process.platform === 'win32'

    const shortDir = path.basename(s.cwd) || s.cwd
    appendOutput(s, `\x1b[90m${shortDir}\x1b[0m \x1b[33m$\x1b[0m ${cmd}\n`)

    const shell = isWin ? process.env.COMSPEC || 'cmd.exe' : process.env.SHELL || '/bin/zsh'
    const args = isWin
      ? ['/d', '/s', '/c', `${cmd} & echo ${markerStart}%CD%${markerEnd}`]
      : ['-lc', `${cmd}\n__cb_ec=$?\nprintf "\\n${markerStart}%s${markerEnd}\\n" "$PWD"\nexit $__cb_ec`]

    const env = {
      ...process.env,
      TERM: 'xterm-256color',
      FORCE_COLOR: '1',
      CLICOLOR_FORCE: '1',
    }

    const proc = spawn(shell, args, {
      cwd: s.cwd,
      env,
      detached: !isWin,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    s.proc = proc
    s.running = true
    s.command = cmd
    s.exitCode = null
    s.killedOnce = false
    emitState(s)

    let pending = ''
    const markerRe = new RegExp(`\\r?\\n?${markerStart}([^\\r\\n]*)${markerEnd}\\r?\\n?`)

    const handleText = (raw) => {
      pending += raw
      const match = markerRe.exec(pending)
      if (match) {
        const before = pending.slice(0, match.index)
        const after = pending.slice(match.index + match[0].length)
        if (before) appendOutput(s, before)
        const nextCwd = match[1]?.trim()
        if (nextCwd) s.cwd = validDir(nextCwd)
        pending = after
        if (pending && !pending.includes(markerStart.slice(0, 8))) {
          appendOutput(s, pending)
          pending = ''
        }
        return
      }
      // Keep a tiny tail in case the marker splits across chunks.
      const keep = markerStart.length + 2
      if (pending.length > keep) {
        const safeIdx = pending.indexOf('__CB_CWD_')
        if (safeIdx === -1) {
          const flush = pending.slice(0, pending.length - keep)
          pending = pending.slice(pending.length - keep)
          appendOutput(s, flush)
        } else if (safeIdx > 0) {
          appendOutput(s, pending.slice(0, safeIdx))
          pending = pending.slice(safeIdx)
        }
      }
    }

    const outDecoder = new StringDecoder('utf8')
    const errDecoder = new StringDecoder('utf8')

    proc.stdout?.on('data', (buf) => handleText(outDecoder.write(buf)))
    proc.stderr?.on('data', (buf) => appendOutput(s, errDecoder.write(buf)))

    proc.on('error', (err) => {
      if (s.proc !== proc) return
      s.proc = null
      s.running = false
      s.exitCode = 1
      appendOutput(s, `\x1b[31mFailed to start command: ${err.message}\x1b[0m\n`)
      emitState(s)
    })

    proc.on('close', (code, signal) => {
      if (s.proc !== proc) return
      const tailOut = outDecoder.end()
      if (tailOut) handleText(tailOut)
      const tailErr = errDecoder.end()
      if (tailErr) appendOutput(s, tailErr)
      if (pending) {
        const cleaned = pending.replace(markerRe, (_m, dir) => {
          if (dir?.trim()) s.cwd = validDir(dir.trim())
          return ''
        })
        if (cleaned) appendOutput(s, cleaned)
        pending = ''
      }
      s.proc = null
      s.running = false
      s.exitCode = code ?? (signal ? 130 : 0)
      if (signal) {
        appendOutput(s, `\x1b[90m[stopped: ${signal}]\x1b[0m\n`)
      } else if (code && code !== 0) {
        appendOutput(s, `\x1b[31m[exit ${code}]\x1b[0m\n`)
      }
      emitState(s)
    })

    return snapshot(s)
  },

  write({ cardId, data }) {
    const s = sessions.get(String(cardId || ''))
    if (!s?.proc?.stdin?.writable) return { ok: false }
    s.proc.stdin.write(String(data ?? ''))
    return { ok: true }
  },

  interrupt({ cardId }) {
    const s = sessions.get(String(cardId || ''))
    if (!s?.proc) return { ok: true, running: false }
    const sig = s.killedOnce ? 'SIGKILL' : 'SIGINT'
    s.killedOnce = true
    killProcessTree(s.proc, sig)
    return { ok: true, signal: sig }
  },

  clear({ cardId }) {
    const s = sessions.get(String(cardId || ''))
    if (!s) return { ok: true }
    s.output = ''
    broadcast({ type: 'clear', cardId: s.cardId })
    return { ok: true }
  },

  dispose({ cardId }) {
    const id = String(cardId || '')
    const s = sessions.get(id)
    if (!s) return { ok: true }
    const proc = s.proc
    s.proc = null
    sessions.delete(id)
    if (proc) killProcessTree(proc, 'SIGTERM')
    return { ok: true }
  },

  disposeAll() {
    for (const s of sessions.values()) {
      const proc = s.proc
      s.proc = null
      if (proc) killProcessTree(proc, 'SIGTERM')
    }
    sessions.clear()
  },
}

const IPC_OPS = new Set(['ensure', 'read', 'run', 'write', 'interrupt', 'clear', 'dispose'])

function serveTerminal() {
  ipcMain.handle('terminal', async (_event, op, args) => {
    try {
      const name = String(op)
      if (!IPC_OPS.has(name)) throw new Error(`Unknown terminal op: ${op}`)
      const payload = args && typeof args === 'object' ? args : {}
      const value = await terminalOps[name](payload)
      return { ok: true, value }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
}

module.exports = { serveTerminal, terminalOps }
