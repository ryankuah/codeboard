// Per-card terminals in the Electron main process: a real login shell on a pseudo-terminal (node-pty) per card.
// - The renderer shows it with xterm.js; output is replayed from a bounded raw buffer when a card mounts again.
// - A headless xterm mirrors the screen so agents (and card_read) get the text a person would see.
// - zsh and bash get a small shell integration (OSC 633, as in VS Code) that reports when a command starts and
//   finishes, its exit code and the working directory. Other shells still work; "running" then falls back to
//   asking the pty for its foreground process.
// Sessions are keyed by card id, so dev servers and scrollback survive sidebar toggles, pickup and promotion.
const { BrowserWindow, ipcMain, session } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Terminal: HeadlessTerminal } = require('@xterm/headless')

const SAFE_ID = /^[\w-]{1,80}$/
const MAX_BUFFER_CHARS = 400_000
const SCROLLBACK = 5000
const FLUSH_MS = 8
const DEFAULT_COLS = 100
const DEFAULT_ROWS = 30

let ptyModule = null
/** node-pty loads lazily; its macOS prebuild ships `spawn-helper` without the exec bit, so restore it once. */
function loadPty() {
  if (ptyModule) return ptyModule
  try {
    const root = path.dirname(require.resolve('node-pty/package.json')).replace('app.asar', 'app.asar.unpacked')
    for (const dir of ['build/Release', `prebuilds/${process.platform}-${process.arch}`]) {
      const helper = path.join(root, dir, 'spawn-helper')
      try {
        const st = fs.statSync(helper)
        if (!(st.mode & 0o111)) fs.chmodSync(helper, 0o755)
      } catch {
        /* not there, or read-only: node-pty reports the failure when it spawns */
      }
    }
  } catch {
    /* resolve failed: require below throws a clear error */
  }
  ptyModule = require('node-pty')
  return ptyModule
}

/** @type {Map<string, any>} */
const sessions = new Map()

function broadcast(payload) {
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && win.webContents.session === session.defaultSession) win.webContents.send('terminal:event', payload)
    }
  } catch {
    /* outside Electron (tests) */
  }
}

function validDir(dir) {
  if (typeof dir === 'string' && dir.trim()) {
    try {
      if (fs.statSync(dir.trim()).isDirectory()) return dir.trim()
    } catch {
      /* fall back */
    }
  }
  return os.homedir()
}

// ─── Shell integration ───────────────────────────────────────────────────────

const ZSH_FORWARD = (file) => `# Codeboard: forward to the user's own ${file}.
if [[ -f "$CODEBOARD_USER_ZDOTDIR/${file}" ]]; then
  CODEBOARD_ZDOTDIR=$ZDOTDIR
  ZDOTDIR=$CODEBOARD_USER_ZDOTDIR
  . "$CODEBOARD_USER_ZDOTDIR/${file}"
  CODEBOARD_USER_ZDOTDIR=$ZDOTDIR
  ZDOTDIR=$CODEBOARD_ZDOTDIR
fi
`

const ZSH_RC = `# Codeboard: run the user's .zshrc, then report prompts and commands (OSC 633).
CODEBOARD_ZDOTDIR=$ZDOTDIR
ZDOTDIR=$CODEBOARD_USER_ZDOTDIR
[[ "$HISTFILE" == "$CODEBOARD_ZDOTDIR/.zsh_history" ]] && HISTFILE="$ZDOTDIR/.zsh_history"
[[ -f "$ZDOTDIR/.zshrc" ]] && . "$ZDOTDIR/.zshrc"
if [[ -z "$CODEBOARD_SHELL_INTEGRATION" ]]; then
  CODEBOARD_SHELL_INTEGRATION=1
  __cb_precmd() {
    local ec=$?
    # Every prompt reports the last status; Codeboard ignores it unless a command was running.
    builtin printf '\\e]633;D;%s\\a' "$ec"
    builtin printf '\\e]633;P;Cwd=%s\\a' "$PWD"
    builtin printf '\\e]633;A\\a'
  }
  __cb_preexec() {
    local c=\${1//$'\\e'/}
    c=\${c//$'\\a'/}
    c=\${c//$'\\n'/ }
    builtin printf '\\e]633;E;%s\\a' "$c"
    builtin printf '\\e]633;C\\a'
  }
  precmd_functions=(__cb_precmd $precmd_functions)
  preexec_functions+=(__cb_preexec)
fi
`

const BASH_RC = `# Codeboard: a login-like bash, then report prompts and commands (OSC 633).
[ -f /etc/profile ] && . /etc/profile
if [ -f ~/.bash_profile ]; then . ~/.bash_profile
elif [ -f ~/.bash_login ]; then . ~/.bash_login
elif [ -f ~/.profile ]; then . ~/.profile
elif [ -f ~/.bashrc ]; then . ~/.bashrc
fi
if [ -z "$CODEBOARD_SHELL_INTEGRATION" ]; then
  CODEBOARD_SHELL_INTEGRATION=1
  __cb_prompt() {
    local ec=$?
    builtin printf '\\e]633;D;%s\\a' "$ec"
    builtin printf '\\e]633;P;Cwd=%s\\a' "$PWD"
    builtin printf '\\e]633;A\\a'
    return $ec
  }
  PROMPT_COMMAND="__cb_prompt\${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
  if [ "\${BASH_VERSINFO[0]}" -gt 4 ] || { [ "\${BASH_VERSINFO[0]}" -eq 4 ] && [ "\${BASH_VERSINFO[1]}" -ge 4 ]; }; then
    PS0=$'\\e]633;C\\a'
  fi
fi
`

let integrationDir = null
function integrationFiles() {
  if (integrationDir) return integrationDir
  const dir = path.join(os.tmpdir(), `codeboard-shell-${process.getuid?.() ?? 'user'}`)
  const zdot = path.join(dir, 'zsh')
  fs.mkdirSync(zdot, { recursive: true })
  const write = (file, text) => {
    try {
      if (fs.readFileSync(file, 'utf8') === text) return
    } catch {
      /* write it */
    }
    fs.writeFileSync(file, text, { mode: 0o644 })
  }
  write(path.join(zdot, '.zshenv'), ZSH_FORWARD('.zshenv'))
  write(path.join(zdot, '.zprofile'), ZSH_FORWARD('.zprofile'))
  write(path.join(zdot, '.zshrc'), ZSH_RC)
  write(path.join(dir, 'bashrc'), BASH_RC)
  integrationDir = { zdot, bashrc: path.join(dir, 'bashrc') }
  return integrationDir
}

function shellLaunch() {
  const shell = process.platform === 'win32' ? process.env.COMSPEC || 'powershell.exe' : process.env.SHELL || '/bin/zsh'
  const name = path.basename(shell).toLowerCase()
  const env = { ...process.env }
  for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'TERM_SESSION_ID', 'ITERM_SESSION_ID', 'TERM_PROGRAM_VERSION']) delete env[k]
  Object.assign(env, { TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Codeboard', CODEBOARD_TERMINAL: '1' })
  if (!env.LANG) env.LANG = 'en_US.UTF-8'
  if (process.platform === 'win32') return { shell, args: [], env, integrated: false }
  try {
    if (name === 'zsh') {
      const files = integrationFiles()
      env.CODEBOARD_USER_ZDOTDIR = process.env.ZDOTDIR || os.homedir()
      env.ZDOTDIR = files.zdot
      return { shell, args: ['-l'], env, integrated: true }
    }
    if (name === 'bash') {
      return { shell, args: ['--init-file', integrationFiles().bashrc, '-i'], env, integrated: true }
    }
  } catch {
    /* no temp dir: a plain login shell */
  }
  return { shell, args: ['-l'], env, integrated: false }
}

// ─── Sessions ────────────────────────────────────────────────────────────────

function snapshot(s) {
  return {
    cardId: s.cardId,
    cwd: s.cwd,
    running: s.running,
    command: s.command,
    exitCode: s.exitCode,
    exited: s.exited,
    buffer: s.buffer,
    seq: s.seq,
  }
}

function emitState(s) {
  broadcast({ type: 'state', cardId: s.cardId, cwd: s.cwd, running: s.running, command: s.command, exitCode: s.exitCode, exited: s.exited })
}

function setRunning(s, running, patch = {}) {
  const changed = s.running !== running || Object.entries(patch).some(([k, v]) => s[k] !== v)
  Object.assign(s, patch)
  s.running = running
  if (changed) emitState(s)
}

function flush(s) {
  s.flushTimer = null
  if (!s.pending) return
  const chunk = s.pending
  s.pending = ''
  broadcast({ type: 'output', cardId: s.cardId, chunk, end: s.seq })
}

function onData(s, data) {
  s.buffer += data
  if (s.buffer.length > MAX_BUFFER_CHARS) {
    // Drop the oldest output at a line break so replay starts on a clean line.
    const cut = s.buffer.length - Math.floor(MAX_BUFFER_CHARS * 0.8)
    const nl = s.buffer.indexOf('\n', cut)
    s.buffer = s.buffer.slice(nl === -1 ? cut : nl + 1)
  }
  s.seq += data.length
  s.pending += data
  s.headless.write(data)
  if (!s.flushTimer) s.flushTimer = setTimeout(() => flush(s), FLUSH_MS)
}

/** Shell integration sequences, seen by the headless terminal exactly where they sit in the output. */
function handleOsc633(s, data) {
  const code = data[0]
  const rest = data.length > 2 ? data.slice(2) : ''
  if (code === 'A') {
    s.integrated = true
    s.promptSeen = true
    for (const fn of s.readyWaiters.splice(0)) fn()
  } else if (code === 'E') {
    s.pendingCommand = rest
  } else if (code === 'C') {
    s.sawStart = true
    s.cmdMarker?.dispose()
    s.cmdMarker = s.headless.registerMarker(0)
    setRunning(s, true, { command: s.pendingCommand || s.command, exitCode: null })
    s.pendingCommand = ''
  } else if (code === 'D') {
    const ec = Number.parseInt(rest, 10)
    const wasRunning = s.running || s.awaitingRun
    if (!wasRunning) return true
    s.awaitingRun = false
    setRunning(s, false, { exitCode: Number.isFinite(ec) ? ec : null })
    for (const w of s.doneWaiters.splice(0)) w()
  } else if (code === 'P') {
    const m = /^Cwd=(.*)$/.exec(rest)
    if (m && m[1] && m[1] !== s.cwd) {
      s.cwd = m[1]
      emitState(s)
    }
  }
  return true
}

function spawnShell(s) {
  const pty = loadPty()
  const launch = shellLaunch()
  s.exited = false
  s.integrated = false
  s.promptSeen = false
  s.sawStart = false
  s.shellName = path.basename(launch.shell)
  s.pty = pty.spawn(launch.shell, launch.args, {
    name: 'xterm-256color',
    cols: s.cols,
    rows: s.rows,
    cwd: validDir(s.cwd),
    env: launch.env,
  })
  const proc = s.pty
  proc.onData((d) => {
    if (s.pty === proc) onData(s, d)
  })
  proc.onExit(({ exitCode }) => {
    if (s.pty !== proc) return
    s.pty = null
    s.exited = true
    s.awaitingRun = false
    onData(s, `\r\n\x1b[90m[Shell exited${exitCode ? ` with code ${exitCode}` : ''}. Press any key to start a new one.]\x1b[0m\r\n`)
    setRunning(s, false, { exitCode: exitCode ?? null })
    for (const w of s.doneWaiters.splice(0)) w()
    for (const fn of s.readyWaiters.splice(0)) fn()
  })
  // Without integration, a command is running while the shell isn't the terminal's foreground process.
  if (!launch.integrated && !s.poll) {
    s.poll = setInterval(() => {
      if (!s.pty || s.integrated) return
      let fg = ''
      try {
        fg = s.pty.process || ''
      } catch {
        return
      }
      const busy = Boolean(fg) && path.basename(fg) !== s.shellName && !/^-?(zsh|bash|sh|fish|login)$/.test(fg)
      if (busy !== s.running) setRunning(s, busy, busy ? { command: fg } : {})
    }, 700)
  }
}

function getOrCreate(cardId, cwd, size) {
  const id = String(cardId || '')
  if (!SAFE_ID.test(id)) throw new Error('Invalid terminal cardId')
  let s = sessions.get(id)
  if (s) return s
  const cols = clampInt(size?.cols, 20, 500, DEFAULT_COLS)
  const rows = clampInt(size?.rows, 5, 300, DEFAULT_ROWS)
  const headless = new HeadlessTerminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true })
  s = {
    cardId: id,
    cwd: validDir(cwd),
    cols,
    rows,
    running: false,
    command: '',
    exitCode: null,
    exited: false,
    buffer: '',
    seq: 0,
    pending: '',
    flushTimer: null,
    headless,
    pty: null,
    poll: null,
    integrated: false,
    promptSeen: false,
    sawStart: false,
    awaitingRun: false,
    pendingCommand: '',
    cmdMarker: null,
    readyWaiters: [],
    doneWaiters: [],
    shellName: '',
  }
  const session = s
  headless.parser.registerOscHandler(633, (data) => handleOsc633(session, data))
  sessions.set(id, s)
  spawnShell(s)
  return s
}

function clampInt(v, min, max, dflt) {
  const n = Math.round(Number(v))
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt
}

/** Wait until the headless terminal has parsed everything written so far. */
function settled(s) {
  return new Promise((resolve) => s.headless.write('', resolve))
}

function waitFor(list, ms) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
      resolve(v)
    }
    const fn = () => finish(true)
    const timer = setTimeout(() => finish(false), ms)
    list.push(fn)
  })
}

/** Screen text as a person sees it: the last `lines` lines of scrollback + viewport, trailing blanks trimmed. */
function screenText(s, lines = 80, fromLine) {
  const buf = s.headless.buffer.active
  const end = buf.length
  const start = Math.max(0, fromLine ?? end - lines)
  const out = []
  for (let i = start; i < end; i++) {
    const line = buf.getLine(i)
    if (!line) continue
    // A wrapped line continues the previous one.
    if (line.isWrapped && out.length) out[out.length - 1] += line.translateToString(true)
    else out.push(line.translateToString(true))
  }
  while (out.length && !out[out.length - 1].trim()) out.pop()
  return out.join('\n')
}

function sessionFor(cardId) {
  return sessions.get(String(cardId || ''))
}

function ensureLive(s) {
  if (!s.pty) {
    s.headless.write('\r\n')
    spawnShell(s)
  }
}

const terminalOps = {
  ensure({ cardId, cwd, cols, rows }) {
    const s = getOrCreate(cardId, cwd, { cols, rows })
    if (cols && rows) terminalOps.resize({ cardId, cols, rows })
    return snapshot(s)
  },

  /** Agent/card_read view: state and the screen as text. */
  async read({ cardId, lines }) {
    const s = sessionFor(cardId)
    if (!s) return null
    await settled(s)
    return {
      cardId: s.cardId,
      cwd: s.cwd,
      running: s.running,
      command: s.command,
      exitCode: s.exitCode,
      exited: s.exited,
      text: screenText(s, clampInt(lines, 1, SCROLLBACK, 80)),
    }
  },

  write({ cardId, data }) {
    const s = sessionFor(cardId)
    if (!s) return { ok: false }
    const text = String(data ?? '')
    if (!s.pty) {
      // A key after the shell exited starts a fresh one.
      ensureLive(s)
      return { ok: true, restarted: true }
    }
    s.pty.write(text)
    return { ok: true }
  },

  resize({ cardId, cols, rows }) {
    const s = sessionFor(cardId)
    if (!s) return { ok: false }
    const c = clampInt(cols, 20, 500, s.cols)
    const r = clampInt(rows, 5, 300, s.rows)
    if (c === s.cols && r === s.rows) return { ok: true }
    s.cols = c
    s.rows = r
    s.headless.resize(c, r)
    try {
      s.pty?.resize(c, r)
    } catch {
      /* exited */
    }
    return { ok: true }
  },

  /**
   * Type a command at the prompt and press Enter, as a person would, so it shows in the card. With `waitMs`, resolve
   * once it finishes (shells with integration) or the wait runs out, with the output so far.
   */
  async run({ cardId, command, cwd, waitMs = 0 }) {
    const cmd = String(command ?? '').replace(/\r\n?/g, '\n').trim()
    if (!cmd) throw new Error('Command is empty')
    const s = getOrCreate(cardId, cwd)
    ensureLive(s)
    if (s.running) throw new Error(`A command is already running in this terminal (${s.command || 'busy'}). Interrupt it first or use another terminal.`)
    if (!s.promptSeen) await waitFor(s.readyWaiters, 6000)
    if (!s.pty) throw new Error('The shell exited before it was ready')
    await settled(s)
    const startLine = s.headless.buffer.active.baseY + s.headless.buffer.active.cursorY
    s.awaitingRun = true
    // Running from the moment it's typed; the shell's next prompt (OSC 633 D) ends it, even if it never started.
    setRunning(s, true, { command: cmd.split('\n')[0], exitCode: null })
    const multi = cmd.includes('\n')
    // Ctrl+U clears anything half-typed at the prompt; zsh takes a multi-line command as one bracketed paste.
    const body = multi && s.shellName === 'zsh' ? `\x1b[200~${cmd}\x1b[201~` : cmd
    s.pty.write(`\x15${body}\r`)
    if (!waitMs) return { ...(await terminalOps.read({ cardId })), finished: false }
    const finished = s.integrated ? await waitFor(s.doneWaiters, waitMs) : false
    if (!finished && !s.integrated) await new Promise((r) => setTimeout(r, Math.min(waitMs, 1500)))
    await settled(s)
    const markerLine = s.cmdMarker && s.cmdMarker.line >= 0 ? s.cmdMarker.line : startLine
    return {
      cardId: s.cardId,
      cwd: s.cwd,
      running: s.running,
      command: cmd,
      exitCode: finished ? s.exitCode : null,
      finished,
      output: screenText(s, 400, Math.max(markerLine, s.headless.buffer.active.length - 400)),
    }
  },

  /**
   * Put text at the prompt without running it (a command dropped onto the terminal, or a new terminal's draft): once
   * the shell is ready, as one bracketed paste, so a multi-line block doesn't run line by line. Enter is left to you.
   */
  async paste({ cardId, text, cwd }) {
    const body = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\n+$/, '')
    if (!body) throw new Error('Nothing to paste')
    const s = getOrCreate(cardId, cwd)
    ensureLive(s)
    if (!s.promptSeen) await waitFor(s.readyWaiters, 6000)
    if (!s.pty) throw new Error('The shell exited before it was ready')
    // zsh takes a bracketed paste as typed text; shells that may not (macOS's bash 3.2) get the lines joined into one
    // command line, so nothing runs before you press Enter. Strip bracketed-paste delimiters so text can't break out.
    const safe = body.replace(/\x1b\[20[01]~/g, '')
    s.pty.write(s.shellName === 'zsh' ? `\x1b[200~${safe}\x1b[201~` : joinLines(safe))
    return { ok: true }
  },

  interrupt({ cardId }) {
    const s = sessionFor(cardId)
    if (!s?.pty) return { ok: true, running: false }
    s.pty.write('\x03')
    return { ok: true }
  },

  clear({ cardId }) {
    const s = sessionFor(cardId)
    if (!s) return { ok: true }
    s.buffer = ''
    s.headless.clear()
    broadcast({ type: 'clear', cardId: s.cardId, seq: s.seq })
    // At a prompt, Ctrl+L makes the shell redraw it on the cleared screen.
    if (s.pty && !s.running) s.pty.write('\x0c')
    return { ok: true }
  },

  dispose({ cardId }) {
    const id = String(cardId || '')
    const s = sessions.get(id)
    if (!s) return { ok: true }
    sessions.delete(id)
    killSession(s)
    return { ok: true }
  },

  disposeAll() {
    for (const s of sessions.values()) killSession(s)
    sessions.clear()
  },
}

function killSession(s) {
  if (s.poll) clearInterval(s.poll)
  if (s.flushTimer) clearTimeout(s.flushTimer)
  const proc = s.pty
  s.pty = null
  for (const w of s.doneWaiters.splice(0)) w()
  for (const fn of s.readyWaiters.splice(0)) fn()
  try {
    proc?.kill()
  } catch {
    /* already gone */
  }
  try {
    s.headless.dispose()
  } catch {
    /* ignore */
  }
}

/** Several shell lines as one line: `; ` between statements, a space after a line that continues (do, then, |, &&…). */
function joinLines(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  let out = ''
  for (const line of lines) {
    if (!out) out = line
    else if (/(?:^|[^\\])(?:\\\\)*\\$/.test(out)) out = `${out.slice(0, -1).trimEnd()} ${line}`
    else out += /(\b(do|then|else|in)|[{|(&])$/.test(out) ? ` ${line}` : `; ${line}`
  }
  return out
}

const IPC_OPS = new Set(['ensure', 'read', 'run', 'paste', 'write', 'resize', 'interrupt', 'clear', 'dispose'])

function serveTerminal() {
  ipcMain.handle('terminal', async (_event, op, args) => {
    try {
      const name = String(op)
      if (!IPC_OPS.has(name)) throw new Error(`Unknown terminal op: ${op}`)
      const payload = args && typeof args === 'object' ? args : {}
      return { ok: true, value: await terminalOps[name](payload) }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
}

module.exports = { serveTerminal, terminalOps }
