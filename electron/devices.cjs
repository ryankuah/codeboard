// iOS simulators and Android emulators through expo-device-hub, plus agent-device for agents.
// Modeled on T3 Code's LocalDeviceHost.ts / DeviceHubProxy.ts / DeviceHubOperations.ts (MIT), reimplemented plainly.
//
// Security: the hub can run shell commands. It binds to 127.0.0.1 with --require-token, the token is read from
// its startup line and never logged or sent to the renderer, and the page reaches the hub only through
//  - the codeboard-device:// protocol, which serves an allowlist of GET stream paths, and
//  - IPC ops that the main process validates (list, boot, shutdown, screenshot, input).
const { spawn, execFile } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { writeAtomic } = require('./card-files.cjs')

const DEVICE_SCHEME = 'codeboard-device'
const HUB_PACKAGE = 'expo-device-hub'
const AGENT_PACKAGE = 'agent-device'
const HUB_ENTRY = ['dist', 'server', 'cli.mjs']
const AGENT_ENTRY = ['bin', 'agent-device.mjs']
const HUB_TOKEN_PATTERN = /\btoken=([\w.~-]+)/
const HUB_READY_TIMEOUT_MS = 30_000
const BOOT_TIMEOUT_MS = 180_000
const LIST_TIMEOUT_MS = 20_000
const SCREENSHOT_TIMEOUT_MS = 20_000
const STOP_GRACE_MS = 3_000
const DEVICE_ID = /^[A-Za-z0-9._:-]{1,128}$/
// expo-device-hub returns no Android devices when avdmanager fails, before it runs adb (see T3's DeviceHubOperations.ts).
const AVDMANAGER_LIST_FAILED = '[android-utils] Failed to run `avdmanager list avd`'

/** GET paths the page may stream through codeboard-device:// (see DeviceHubProxy.ts ALLOWED_PATHS). */
const STREAM_PATHS = [/^\/vendor\/serve-sim\/helper\/[A-Za-z0-9-]{1,64}\/stream\.mjpeg$/]

// iOS HID usages for KeyboardEvent.code (from T3's client-runtime stream.ts).
const HID_USAGE_BY_CODE = {
  Enter: 0x28, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b, Space: 0x2c, Minus: 0x2d, Equal: 0x2e,
  BracketLeft: 0x2f, BracketRight: 0x30, Backslash: 0x31, Semicolon: 0x33, Quote: 0x34, Backquote: 0x35,
  Comma: 0x36, Period: 0x37, Slash: 0x38, Delete: 0x4c, ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51,
  ArrowUp: 0x52, ControlLeft: 0xe0, ShiftLeft: 0xe1, AltLeft: 0xe2, MetaLeft: 0xe3, ControlRight: 0xe4,
  ShiftRight: 0xe5, AltRight: 0xe6, MetaRight: 0xe7,
}
function hidUsageForCode(code) {
  if (/^Key[A-Z]$/.test(code)) return 0x04 + (code.charCodeAt(3) - 65)
  if (/^Digit[1-9]$/.test(code)) return 0x1e + (code.charCodeAt(5) - 49)
  if (code === 'Digit0') return 0x27
  return HID_USAGE_BY_CODE[code] ?? null
}
const IOS_MSG_TOUCH = 0x03
const IOS_MSG_BUTTON = 0x04
const IOS_MSG_KEY = 0x06
const IOS_MSG_ORIENTATION = 0x07
const IOS_TAG_SCREEN_CONFIG = 0x82
const IOS_TAG_INPUT_ADMITTED = 0x83
const IOS_ORIENTATIONS = ['portrait', 'landscape_left', 'portrait_upside_down', 'landscape_right']
const tagged = (tag, payload) => Buffer.concat([Buffer.from([tag]), Buffer.from(JSON.stringify(payload))])

function redactToken(text) {
  return String(text).replace(new RegExp(HUB_TOKEN_PATTERN.source, 'g'), 'token=<redacted>')
}

function isStreamPathAllowed(p) {
  return STREAM_PATHS.some((re) => re.test(p))
}

// Some packages (agent-device) don't export package.json, so look it up along the module search paths.
function findPackageJson(name) {
  for (const dir of require.resolve.paths(name) || []) {
    const candidate = path.join(dir, name, 'package.json')
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error(`${name} not found`)
}

function packageInfo(name, entry) {
  try {
    const pkgPath = findPackageJson(name)
    const dir = path.dirname(pkgPath)
    const version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version
    // In a packaged app the package is unpacked next to app.asar; spawned processes need the real path.
    const entryPath = path.join(dir, ...entry).replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`)
    return { name, version, entryPath, installed: fs.existsSync(entryPath.replace('app.asar.unpacked', 'app.asar')) || fs.existsSync(entryPath) }
  } catch {
    return { name, version: undefined, entryPath: '', installed: false }
  }
}

function pinnedVersion(name) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'))
    return pkg.dependencies?.[name]
  } catch {
    return undefined
  }
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeoutMs ?? 8000, env: opts.env ?? process.env, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err })
    })
  })
}

function reserveLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function processStartTime(pid) {
  const r = await run('ps', ['-o', 'lstart=', '-p', String(pid)], { timeoutMs: 5000 })
  return r.code === 0 ? r.stdout.trim() : ''
}

async function processCommand(pid) {
  const r = await run('ps', ['-o', 'command=', '-p', String(pid)], { timeoutMs: 5000 })
  return r.code === 0 ? r.stdout.trim() : ''
}

function defaultSettings() {
  return { androidSdkPath: '', agentsCanDrive: true, defaultDeviceId: '' }
}

/**
 * @param {{ stateDir: string, nodePath?: string, nodeEnv?: Record<string,string>, emit?: (ev: any) => void,
 *           platform?: NodeJS.Platform, homedir?: string, env?: NodeJS.ProcessEnv }} opts
 */
function createDeviceManager(opts) {
  const stateDir = opts.stateDir
  const platform = opts.platform ?? process.platform
  const home = opts.homedir ?? os.homedir()
  const baseEnv = opts.env ?? process.env
  const emit = opts.emit ?? (() => {})
  const nodePath = opts.nodePath ?? process.execPath
  const nodeEnv = opts.nodeEnv ?? (process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {})
  const settingsPath = path.join(stateDir, 'settings.json')
  const hubStatePath = path.join(stateDir, 'hub.json')
  const hubDir = path.join(stateDir, 'hub')
  const agentDir = path.join(stateDir, 'agent-device')

  let settings = { ...defaultSettings(), ...readJson(settingsPath) }
  /** @type {{ child: import('node:child_process').ChildProcess, origin: string, token: string, startedAt: number } | null} */
  let hub = null
  let hubStarting = null
  let spawningChild = null
  let hubStatus = { state: 'stopped', error: '' }
  let stopping = false
  const inputs = new Map() // deviceId -> { ws, refs, admitted, screen, platform }

  function readJson(file) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return {}
    }
  }
  function writeJson(file, value, mode) {
    writeAtomic(file, JSON.stringify(value, null, 2), mode ? { mode } : undefined)
  }
  function setHubStatus(next) {
    hubStatus = { ...hubStatus, ...next }
    emit({ type: 'hub', status: hubStatus })
  }

  // ─── Toolchain ─────────────────────────────────────────────────────────────

  function androidSdkCandidates() {
    return [settings.androidSdkPath, baseEnv.ANDROID_HOME, baseEnv.ANDROID_SDK_ROOT, path.join(home, 'Library', 'Android', 'sdk'), path.join(home, 'Android', 'Sdk')]
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => p.trim())
  }

  function androidSdk() {
    const manual = settings.androidSdkPath?.trim()
    for (const root of androidSdkCandidates()) {
      if (fs.existsSync(root)) {
        const source = root === manual ? 'settings' : root === baseEnv.ANDROID_HOME ? 'ANDROID_HOME' : root === baseEnv.ANDROID_SDK_ROOT ? 'ANDROID_SDK_ROOT' : 'default location'
        return { root, source }
      }
    }
    return { root: '', source: manual ? 'settings (not found)' : '' }
  }

  async function toolchain() {
    const sdk = androidSdk()
    const exe = platform === 'win32' ? '.exe' : ''
    const adb = sdk.root ? path.join(sdk.root, 'platform-tools', `adb${exe}`) : ''
    const emulator = sdk.root ? path.join(sdk.root, 'emulator', `emulator${exe}`) : ''
    let ios = { available: false, detail: 'iOS simulators need macOS.', fix: '' }
    if (platform === 'darwin') {
      const dev = await run('xcode-select', ['-p'])
      const simctl = await run('xcrun', ['--find', 'simctl'])
      const xcodeVersion = await run('xcodebuild', ['-version'])
      if (simctl.code === 0) {
        ios = {
          available: true,
          detail: `${xcodeVersion.code === 0 ? xcodeVersion.stdout.split('\n')[0] : 'Xcode'} · simctl found`,
          developerDir: dev.stdout.trim(),
          fix: '',
        }
      } else {
        ios = {
          available: false,
          detail: dev.code === 0 ? `simctl not found under ${dev.stdout.trim()}` : 'Xcode is not installed',
          fix: dev.code === 0 && dev.stdout.includes('CommandLineTools')
            ? 'Install Xcode from the App Store, then run: sudo xcode-select -s /Applications/Xcode.app'
            : 'Install Xcode from the App Store and open it once to finish setup.',
        }
      }
    }
    const adbFound = Boolean(adb && fs.existsSync(adb))
    const emulatorFound = Boolean(emulator && fs.existsSync(emulator))
    // Only the current command-line tools count: the legacy tools/bin/avdmanager usually fails on modern Java.
    const avdmanagerPath = sdk.root ? path.join(sdk.root, 'cmdline-tools', 'latest', 'bin', `avdmanager${platform === 'win32' ? '.bat' : ''}`) : ''
    const avdmanager = avdmanagerPath && fs.existsSync(avdmanagerPath) ? avdmanagerPath : ''
    const android = {
      available: adbFound && emulatorFound,
      sdkPath: sdk.root,
      sdkSource: sdk.source,
      candidates: androidSdkCandidates(),
      adb: { found: adbFound, path: adb, fix: adbFound ? '' : sdk.root ? 'Install "Android SDK Platform-Tools" in Android Studio → SDK Manager.' : 'Install Android Studio, or set the SDK path below.' },
      emulator: { found: emulatorFound, path: emulator, fix: emulatorFound ? '' : sdk.root ? 'Install "Android Emulator" in Android Studio → SDK Manager.' : 'Install Android Studio, or set the SDK path below.' },
      // Optional: the hub lists AVDs with avdmanager; without it Codeboard falls back to `emulator -list-avds`.
      avdmanager: { found: Boolean(avdmanager), path: avdmanager, fix: avdmanager ? '' : 'Optional: install "Android SDK Command-line Tools" in Android Studio → SDK Manager.' },
    }
    const hubPkg = packageInfo(HUB_PACKAGE, HUB_ENTRY)
    const agentPkg = packageInfo(AGENT_PACKAGE, AGENT_ENTRY)
    return {
      ios,
      android,
      tools: {
        hub: { ...hubPkg, pinned: pinnedVersion(HUB_PACKAGE) },
        agentDevice: { ...agentPkg, pinned: pinnedVersion(AGENT_PACKAGE) },
      },
    }
  }

  // ─── Hub lifecycle ─────────────────────────────────────────────────────────

  // Check the recorded PID, its start time and its command line before killing: the PID may be recycled.
  async function reapStaleHub() {
    const prev = readJson(hubStatePath)
    if (!Number.isInteger(prev?.pid) || prev.pid <= 0) return false
    let reaped = false
    if (isAlive(prev.pid)) {
      const [started, command] = await Promise.all([processStartTime(prev.pid), processCommand(prev.pid)])
      if (started && started === prev.startTime && prev.entryPath && command.includes(prev.entryPath)) {
        try {
          process.kill(prev.pid, 'SIGTERM')
          reaped = true
        } catch {
          /* already gone */
        }
      }
    }
    try {
      fs.rmSync(hubStatePath, { force: true })
    } catch {
      /* ignore */
    }
    return reaped
  }

  function hubEnv() {
    const env = { ...baseEnv, ...nodeEnv, FORCE_COLOR: '0', NO_COLOR: '1', EXPO_DEVICE_HUB_STATE_DIR: hubDir }
    const sdk = androidSdk()
    if (sdk.root) {
      env.ANDROID_HOME = sdk.root
      env.ANDROID_SDK_ROOT = sdk.root
      env.PATH = [path.join(sdk.root, 'cmdline-tools', 'latest', 'bin'), path.join(sdk.root, 'platform-tools'), path.join(sdk.root, 'emulator'), env.PATH || ''].join(path.delimiter)
    }
    return env
  }

  async function waitReady(origin, child, getSpawnError) {
    const deadline = Date.now() + HUB_READY_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (stopping) throw new Error('The device hub was stopped during startup.')
      const spawnErr = getSpawnError()
      if (spawnErr) throw spawnErr
      if (child.exitCode !== null) throw new Error(`The device hub exited during startup (code ${child.exitCode}).`)
      try {
        const res = await fetch(`${origin}/readyz`, { signal: AbortSignal.timeout(2000) })
        if (res.ok) return
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    throw new Error('The device hub did not answer within 30 seconds.')
  }

  async function spawnHub() {
    const pkg = packageInfo(HUB_PACKAGE, HUB_ENTRY)
    if (!pkg.installed) throw new Error(`${HUB_PACKAGE} is not installed. Run npm install.`)
    await reapStaleHub()
    if (stopping) throw new Error('The device hub was stopped during startup.')
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 })
    const port = await reserveLoopbackPort()
    const origin = `http://127.0.0.1:${port}`
    const args = [
      pkg.entryPath,
      '--port', String(port),
      '--host', '127.0.0.1',
      // Only the main process, which reads the printed token, talks to the hub.
      '--require-token',
      '--hide-sidebar',
      '--hide-boot-device',
      ...(platform === 'darwin' ? [] : ['--platform', 'android']),
    ]
    const child = spawn(nodePath, args, { env: hubEnv(), cwd: stateDir, stdio: ['ignore', 'pipe', 'pipe'], shell: false })
    spawningChild = child
    let spawnErr = null
    child.on('error', (err) => {
      spawnErr = err
    })
    let tokenResolve
    const tokenPromise = new Promise((r) => (tokenResolve = r))
    let tail = ''
    const onData = (chunk) => {
      const text = String(chunk)
      const m = HUB_TOKEN_PATTERN.exec(text)
      if (m) tokenResolve(m[1])
      // Keep a redacted tail for error messages; the token never leaves this function.
      tail = (tail + redactToken(text)).slice(-4000)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    const startedAt = Date.now()
    let tokenTimer = null
    try {
      await waitReady(origin, child, () => spawnErr)
      const token = await Promise.race([
        tokenPromise,
        new Promise((_, reject) => {
          tokenTimer = setTimeout(() => reject(new Error('The device hub did not print a session token.')), HUB_READY_TIMEOUT_MS)
        }),
      ])
      if (stopping) throw new Error('The device hub was stopped during startup.')
      const startTime = await processStartTime(child.pid)
      writeJson(hubStatePath, { pid: child.pid, port, entryPath: pkg.entryPath, startTime })
      const h = { child, origin, token, startedAt, tail: () => tail }
      child.once('exit', (code, signal) => {
        if (hub !== h) return
        hub = null
        closeAllInputs()
        try {
          fs.rmSync(hubStatePath, { force: true })
        } catch {
          /* ignore */
        }
        if (!stopping) setHubStatus({ state: 'error', error: `The device hub exited (${signal || `code ${code}`}). ${lastLine(tail)}`.trim() })
      })
      return h
    } catch (err) {
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      const detail = lastLine(tail)
      throw new Error(`${err instanceof Error ? err.message : String(err)}${detail ? ` ${detail}` : ''}`)
    } finally {
      if (tokenTimer) clearTimeout(tokenTimer)
      if (spawningChild === child) spawningChild = null
    }
  }

  function lastLine(text) {
    return String(text || '').trim().split(/\r?\n/).filter(Boolean).slice(-1)[0]?.slice(0, 300) || ''
  }

  async function ensureHub() {
    if (hub) return hub
    if (hubStarting) return hubStarting
    stopping = false
    setHubStatus({ state: 'starting', error: '' })
    hubStarting = spawnHub()
      .then((h) => {
        if (stopping) {
          try {
            h.child.kill('SIGTERM')
          } catch {
            /* ignore */
          }
          throw new Error('The device hub was stopped during startup.')
        }
        hub = h
        setHubStatus({ state: 'running', error: '', startedAt: h.startedAt })
        return h
      })
      .catch((err) => {
        if (!stopping) setHubStatus({ state: 'error', error: err instanceof Error ? err.message : String(err) })
        throw err
      })
      .finally(() => {
        hubStarting = null
      })
    return hubStarting
  }

  async function stopHub() {
    stopping = true
    closeAllInputs()
    const h = hub || (hubStarting ? await hubStarting.catch(() => null) : null)
    hub = null
    if (h && h.child.exitCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            h.child.kill('SIGKILL')
          } catch {
            /* ignore */
          }
          resolve()
        }, STOP_GRACE_MS)
        h.child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
        try {
          h.child.kill('SIGTERM')
        } catch {
          clearTimeout(timer)
          resolve()
        }
      })
    }
    try {
      fs.rmSync(hubStatePath, { force: true })
    } catch {
      /* ignore */
    }
    setHubStatus({ state: 'stopped', error: '' })
  }

  /** Synchronous best-effort stop for app quit. */
  function stopHubNow() {
    stopping = true
    closeAllInputs()
    for (const proc of [hub?.child, spawningChild]) {
      if (proc && proc.exitCode === null) {
        try {
          proc.kill('SIGTERM')
        } catch {
          /* ignore */
        }
      }
    }
    hub = null
    spawningChild = null
    try {
      fs.rmSync(hubStatePath, { force: true })
    } catch {
      /* ignore */
    }
  }

  async function hubFetch(p, init = {}, timeoutMs = 15_000) {
    const h = await ensureHub()
    const headers = { ...(init.headers || {}), authorization: `Bearer ${h.token}` }
    if (init.json !== undefined) headers['content-type'] = 'application/json'
    return fetch(`${h.origin}${p}`, {
      method: init.method || 'GET',
      headers,
      body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    })
  }

  async function hubJson(p, init, timeoutMs) {
    const res = await hubFetch(p, init, timeoutMs)
    const text = await res.text()
    let body
    try {
      body = JSON.parse(text)
    } catch {
      body = { ok: false, error: text.slice(0, 300) }
    }
    if (!res.ok) throw new Error(body?.error || `Device hub answered ${res.status}`)
    return body
  }

  // ─── Device operations ─────────────────────────────────────────────────────

  async function list() {
    const tc = await toolchain()
    if (!tc.ios.available && !tc.android.available) {
      return { devices: [], warnings: [], toolchain: tc }
    }
    const body = await hubJson('/api/devices', {}, LIST_TIMEOUT_MS)
    const devices = [...(body.simulators || []), ...(body.emulators || [])]
      .filter((d) => d && typeof d.id === 'string')
      .map((d) => ({
        id: d.id,
        name: String(d.name || d.id),
        version: String(d.version || ''),
        platform: d.platform === 'android' ? 'android' : 'ios',
        booted: Boolean(d.booted),
        supported: d.supported !== false,
        lastUsedAt: typeof d.lastUsedAt === 'number' ? d.lastUsedAt : 0,
      }))
    const hubErrors = (body.errors || []).map((e) => String(e?.message || '')).filter(Boolean)
    // expo-device-hub returns no Android devices when avdmanager fails; list them the way it would (as T3 does).
    const avdmanagerFailed = hubErrors.some((m) => m.startsWith(AVDMANAGER_LIST_FAILED))
    if (tc.android.available && avdmanagerFailed) {
      for (const d of await androidFallbackDevices(tc)) if (!devices.some((x) => x.platform === 'android' && (x.id === d.id || x.name === d.name))) devices.push(d)
    }
    // A missing Android SDK is explained by the toolchain status, and a missing avdmanager is covered above.
    const warnings = hubErrors.filter((m) => !(m.startsWith('[android-utils]') && (!tc.android.available || m.startsWith(AVDMANAGER_LIST_FAILED))))
    return { devices, warnings, toolchain: tc }
  }

  async function androidFallbackDevices(tc) {
    const out = []
    const env = hubEnv()
    const adb = await run(tc.android.adb.path, ['devices', '-l'], { env, timeoutMs: 8000 })
    if (adb.code === 0) {
      for (const line of adb.stdout.split(/\r?\n/).slice(1)) {
        const m = /^(\S+)\s+device\b(.*)$/.exec(line.trim())
        if (!m) continue
        const model = /model:(\S+)/.exec(m[2])?.[1]?.replace(/_/g, ' ')
        out.push({ id: m[1], name: model || m[1], version: 'Android', platform: 'android', booted: true, supported: true, lastUsedAt: 0 })
      }
    }
    const avds = await run(tc.android.emulator.path, ['-list-avds'], { env, timeoutMs: 8000 })
    if (avds.code === 0) {
      for (const name of avds.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('INFO'))) {
        out.push({ id: name, name: name.replace(/_/g, ' '), version: 'Android', platform: 'android', booted: false, supported: true, lastUsedAt: 0 })
      }
    }
    return out
  }

  function checkDevice(device) {
    const { id, platform: p } = device && typeof device === 'object' ? device : {}
    if (typeof id !== 'string' || !DEVICE_ID.test(id)) throw new Error('Invalid device id')
    if (p !== 'ios' && p !== 'android') throw new Error('Invalid platform')
  }

  async function boot(device) {
    checkDevice(device)
    const result = await hubJson('/api/devices/boot', { method: 'POST', json: { platform: device.platform, id: device.id, name: String(device.name || '') } }, BOOT_TIMEOUT_MS)
    if (!result.ok) {
      const detail = [result.error, ...(result.errors || []).map((e) => e?.message)].filter(Boolean).join(' ')
      throw new Error(detail || 'The device did not boot.')
    }
    const bootedId = result.serial || result.id || device.id
    // Booting alone does not attach a serve-sim helper; the grid start does both and is idempotent.
    if (device.platform === 'ios') await attach(device)
    return { id: bootedId }
  }

  async function attach(device) {
    checkDevice(device)
    if (device.platform !== 'ios') return { ok: true }
    const r = await hubJson('/vendor/serve-sim/grid/api/start', { method: 'POST', json: { udid: device.id } }, BOOT_TIMEOUT_MS)
    if (!r.ok) throw new Error(r.error || 'Could not attach the simulator stream.')
    return { ok: true }
  }

  async function shutdown(device) {
    checkDevice(device)
    closeInput(device.id, true)
    if (device.platform === 'ios') {
      await hubJson('/vendor/serve-sim/grid/api/shutdown', { method: 'POST', json: { udid: device.id } }, 60_000).catch(async (err) => {
        const { devices } = await list()
        if (devices.find((d) => d.id === device.id)?.booted !== false) throw err
      })
    } else {
      await hubJson('/api/devices/shutdown', { method: 'POST', json: { platform: device.platform, id: device.id } }, 60_000)
    }
    return { ok: true }
  }

  async function screenshot(device) {
    checkDevice(device)
    const vendor = device.platform === 'ios' ? '/vendor/serve-sim' : '/vendor/serve-emu'
    const res = await hubFetch(`${vendor}/api/screenshot?device=${encodeURIComponent(device.id)}`, { method: 'POST' }, SCREENSHOT_TIMEOUT_MS)
    if (!res.ok) throw new Error(`Screenshot failed (${res.status})`)
    const buf = Buffer.from(await res.arrayBuffer())
    return { dataUrl: `data:image/png;base64,${buf.toString('base64')}` }
  }

  // ─── Stream (codeboard-device://hub/<path>) ────────────────────────────────

  async function streamResponse(url, signal) {
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      return new Response('Bad Request', { status: 400 })
    }
    if (parsed.hostname !== 'hub' || !isStreamPathAllowed(parsed.pathname)) return new Response('Not Found', { status: 404 })
    const h = hub
    if (!h) return new Response('Device hub is not running', { status: 503 })
    try {
      const res = await fetch(`${h.origin}${parsed.pathname}`, { headers: { authorization: `Bearer ${h.token}` }, signal })
      const headers = new Headers()
      const type = res.headers.get('content-type')
      if (type) headers.set('content-type', type)
      headers.set('cache-control', 'no-store, no-transform')
      headers.set('x-content-type-options', 'nosniff')
      return new Response(endCleanly(res.body), { status: res.status, headers })
    } catch {
      return new Response('Device stream unavailable', { status: 502 })
    }
  }

  // A hub that stops or restarts cuts its streams mid-response; end the page's response instead of failing it.
  function endCleanly(body) {
    if (!body) return body
    const reader = body.getReader()
    return new ReadableStream({
      async pull(controller) {
        try {
          const { value, done } = await reader.read()
          if (done) controller.close()
          else controller.enqueue(value)
        } catch {
          controller.close()
        }
      },
      cancel(reason) {
        return reader.cancel(reason).catch(() => {})
      },
    })
  }

  // ─── Input (one hub WebSocket per device, shared by every mounted view) ────

  function closeAllInputs() {
    for (const id of [...inputs.keys()]) closeInput(id, true)
  }

  function closeInput(deviceId, force = false) {
    const entry = inputs.get(deviceId)
    if (!entry) return
    entry.refs = force ? 0 : Math.max(0, entry.refs - 1)
    if (entry.refs > 0) return
    inputs.delete(deviceId)
    clearTimeout(entry.retry)
    entry.closed = true
    try {
      entry.ws?.close()
    } catch {
      /* ignore */
    }
    emit({ type: 'input', deviceId, connected: false })
  }

  async function openSocket(entry, deviceId) {
    const WebSocket = require('ws')
    const h = await ensureHub()
    if (entry.closed) return
    // serve-sim's helper accepts HID and pushes its screen config only once capture runs; touching MJPEG starts it.
    try {
      const prime = await fetch(`${h.origin}/vendor/serve-sim/helper/${encodeURIComponent(deviceId)}/stream.mjpeg`, {
        headers: { authorization: `Bearer ${h.token}` },
        signal: AbortSignal.timeout(2000),
      })
      const reader = prime.body?.getReader()
      if (reader) {
        await reader.read()
        await reader.cancel().catch(() => {})
      }
    } catch {
      /* best effort */
    }
    if (entry.closed) return
    const ws = new WebSocket(`${h.origin.replace(/^http/, 'ws')}/vendor/serve-sim/helper/ws?device=${encodeURIComponent(deviceId)}`, {
      headers: { authorization: `Bearer ${h.token}`, origin: h.origin },
    })
    entry.ws = ws
    entry.admitted = false
    ws.on('message', (data) => {
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data)
      if (!bytes.length) return
      if (bytes[0] === IOS_TAG_INPUT_ADMITTED) {
        entry.admitted = true
        emit({ type: 'input', deviceId, connected: !entry.screen?.inputUnavailable })
        return
      }
      if (bytes[0] === IOS_TAG_SCREEN_CONFIG) {
        try {
          const cfg = JSON.parse(bytes.subarray(1).toString('utf8'))
          entry.screen = {
            width: Number(cfg.width) || 0,
            height: Number(cfg.height) || 0,
            orientation: IOS_ORIENTATIONS.includes(cfg.orientation) ? cfg.orientation : 'portrait',
            inputUnavailable: cfg.inputUnavailable === true,
          }
          emit({ type: 'screen', deviceId, screen: entry.screen })
          emit({ type: 'input', deviceId, connected: entry.admitted && !entry.screen.inputUnavailable })
        } catch {
          /* ignore malformed config */
        }
      }
    })
    ws.on('error', () => {})
    ws.on('close', () => {
      if (entry.ws !== ws) return
      entry.ws = null
      entry.admitted = false
      if (entry.closed) return
      emit({ type: 'input', deviceId, connected: false })
      entry.retry = setTimeout(() => void openSocket(entry, deviceId).catch(() => {}), 1500)
    })
  }

  async function connectInput({ deviceId, platform: p }) {
    checkDevice({ id: deviceId, platform: p })
    if (p !== 'ios') return { ok: false, error: 'Android input is not supported yet.' }
    const existing = inputs.get(deviceId)
    if (existing) {
      existing.refs++
      if (existing.screen) emit({ type: 'screen', deviceId, screen: existing.screen })
      emit({ type: 'input', deviceId, connected: Boolean(existing.admitted && !existing.screen?.inputUnavailable) })
      return { ok: true }
    }
    const entry = { ws: null, refs: 1, admitted: false, screen: null, closed: false, retry: null }
    inputs.set(deviceId, entry)
    try {
      await openSocket(entry, deviceId)
    } catch (err) {
      if (inputs.get(deviceId) === entry) {
        inputs.delete(deviceId)
        entry.closed = true
      }
      throw err
    }
    return { ok: true }
  }

  function rawPoint(screen, x, y) {
    // serve-sim streams the raw framebuffer; rotated devices need input remapped into that space.
    if (!screen || screen.width > screen.height) return { x, y }
    switch (screen.orientation) {
      case 'landscape_left':
        return { x: y, y: 1 - x }
      case 'landscape_right':
        return { x: 1 - y, y: x }
      case 'portrait_upside_down':
        return { x: 1 - x, y: 1 - y }
      default:
        return { x, y }
    }
  }

  function input(msg) {
    const entry = inputs.get(String(msg?.deviceId || ''))
    if (!entry?.ws || entry.ws.readyState !== 1 || !entry.admitted) return { ok: false }
    const send = (buf) => entry.ws.send(buf)
    const clamp = (v) => Math.min(1, Math.max(0, Number(v) || 0))
    switch (msg.kind) {
      case 'touch': {
        const phase = msg.phase === 'begin' || msg.phase === 'move' || msg.phase === 'end' ? msg.phase : null
        if (!phase) return { ok: false }
        send(tagged(IOS_MSG_TOUCH, { type: phase, ...rawPoint(entry.screen, clamp(msg.x), clamp(msg.y)) }))
        return { ok: true }
      }
      case 'key': {
        const usage = hidUsageForCode(String(msg.code || ''))
        const phase = msg.phase === 'up' ? 'up' : 'down'
        if (usage === null) return { ok: false }
        send(tagged(IOS_MSG_KEY, { type: phase, usage }))
        return { ok: true }
      }
      case 'button': {
        const name = msg.button === 'home' ? 'home' : msg.button === 'appSwitcher' ? 'app_switcher' : msg.button === 'lock' ? 'lock' : null
        if (!name) return { ok: false }
        send(tagged(IOS_MSG_BUTTON, { button: name }))
        return { ok: true }
      }
      case 'rotate': {
        const cur = entry.screen?.orientation ?? 'portrait'
        const next = IOS_ORIENTATIONS[(IOS_ORIENTATIONS.indexOf(cur) + 1) % IOS_ORIENTATIONS.length]
        send(tagged(IOS_MSG_ORIENTATION, { orientation: next }))
        return { ok: true }
      }
      default:
        return { ok: false }
    }
  }

  // ─── agent-device MCP server for a thread ──────────────────────────────────

  /**
   * Stdio MCP server entry that pins agent-device to one device, or null when agents may not drive devices.
   * @param {{ threadId: string, device: { id: string, platform: 'ios'|'android', name?: string } }} ctx
   */
  function agentMcpServer(ctx) {
    if (!settings.agentsCanDrive || !ctx?.device) return null
    try {
      checkDevice(ctx.device)
    } catch {
      return null
    }
    const pkg = packageInfo(AGENT_PACKAGE, AGENT_ENTRY)
    if (!pkg.installed) return null
    const key = crypto.createHash('sha256').update(JSON.stringify([ctx.threadId || '', ctx.device.id])).digest('hex').slice(0, 20)
    const configPath = path.join(agentDir, 'pins', `${key}.json`)
    const pin = ctx.device.platform === 'ios' ? { platform: 'ios', udid: ctx.device.id } : { platform: 'android', serial: ctx.device.id }
    writeJson(configPath, { devicePin: pin }, 0o600)
    const sdkRoot = androidSdk().root
    const env = {
      ...nodeEnv,
      AGENT_DEVICE_CONFIG: configPath,
      AGENT_DEVICE_SESSION: `codeboard-${key}`,
      AGENT_DEVICE_STATE_DIR: path.join(agentDir, 'state'),
      AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1',
      AGENT_DEVICE_PLATFORM: ctx.device.platform,
      ...(sdkRoot ? { ANDROID_HOME: sdkRoot } : {}),
    }
    return { name: 'agent_device', command: nodePath, args: [pkg.entryPath, 'mcp'], env }
  }

  // ─── Settings & status ─────────────────────────────────────────────────────

  function getSettings() {
    return { ...settings }
  }

  async function setSettings(patch) {
    const next = { ...settings }
    if (typeof patch?.androidSdkPath === 'string') next.androidSdkPath = patch.androidSdkPath.trim()
    if (typeof patch?.agentsCanDrive === 'boolean') next.agentsCanDrive = patch.agentsCanDrive
    if (typeof patch?.defaultDeviceId === 'string') next.defaultDeviceId = patch.defaultDeviceId.trim()
    const sdkChanged = next.androidSdkPath !== settings.androidSdkPath
    settings = next
    writeJson(settingsPath, settings)
    // The hub reads ANDROID_HOME at startup; restart it so a new SDK path takes effect.
    if (sdkChanged && hub) await restartHub().catch(() => {})
    return getSettings()
  }

  async function restartHub() {
    await stopHub()
    await ensureHub()
    return { hub: hubStatus }
  }

  async function status() {
    return { toolchain: await toolchain(), hub: hubStatus, settings: getSettings() }
  }

  return {
    toolchain,
    status,
    list,
    boot,
    attach,
    shutdown,
    screenshot,
    connectInput,
    disconnectInput: ({ deviceId }) => (closeInput(String(deviceId || '')), { ok: true }),
    input,
    streamResponse,
    agentMcpServer,
    getSettings,
    setSettings,
    ensureHub,
    restartHub,
    stopHub,
    stopHubNow,
    reapStaleHub,
    /** PID of the running or starting hub (never its URL or token), or null. */
    _hubState: () => {
      const proc = hub?.child || spawningChild
      return proc?.pid ? { pid: proc.pid } : null
    },
  }
}

/** Call before the app is ready. */
function registerDeviceScheme() {
  const { protocol } = require('electron')
  protocol.registerSchemesAsPrivileged([
    { scheme: DEVICE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  ])
}

function serveDevices(manager) {
  const { ipcMain, protocol } = require('electron')
  protocol.handle(DEVICE_SCHEME, (request) => manager.streamResponse(request.url, request.signal))
  const OPS = new Set(['status', 'list', 'boot', 'attach', 'shutdown', 'screenshot', 'connectInput', 'disconnectInput', 'input', 'setSettings', 'restartHub'])
  ipcMain.handle('devices', async (_event, op, args) => {
    try {
      if (!OPS.has(String(op))) throw new Error(`Unknown devices op: ${op}`)
      const payload = args && typeof args === 'object' ? args : {}
      const value = await manager[op](payload)
      return { ok: true, value }
    } catch (e) {
      return { ok: false, error: redactToken(e instanceof Error ? e.message : String(e)) }
    }
  })
}

module.exports = {
  createDeviceManager,
  registerDeviceScheme,
  serveDevices,
  isStreamPathAllowed,
  hidUsageForCode,
  redactToken,
  DEVICE_SCHEME,
}
