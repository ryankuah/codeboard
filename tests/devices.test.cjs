// Device manager: stream allowlist, token redaction, stale hub reaping, agent-device MCP pinning.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, execFileSync } = require('node:child_process')
const { createDeviceManager, isStreamPathAllowed, hidUsageForCode, redactToken } = require('../electron/devices.cjs')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'codeboard-devices-'))
const startTime = (pid) => execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)]).toString().trim()
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const waitDead = async (pid) => {
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50))
  return !alive(pid)
}

test('device stream allowlist only admits per-device MJPEG GET paths', () => {
  assert.ok(isStreamPathAllowed('/vendor/serve-sim/helper/8451610C-0802-40CA-B468-006C96FD2EEB/stream.mjpeg'))
  for (const p of [
    '/api/devices',
    '/api/devices/boot',
    '/vendor/serve-sim/api/screenshot',
    '/vendor/serve-sim/helper/ws',
    '/vendor/serve-sim/helper/../../api/exec/stream.mjpeg',
    '/vendor/serve-sim/helper/abc/stream.mjpeg/extra',
    '/?token=x',
  ]) {
    assert.equal(isStreamPathAllowed(p), false, p)
  }
})

test('hub token is redacted and keyboard codes map to iOS HID usages', () => {
  assert.equal(redactToken('Local: http://localhost:3400/?token=abc.DEF~123-x'), 'Local: http://localhost:3400/?token=<redacted>')
  assert.equal(hidUsageForCode('KeyA'), 0x04)
  assert.equal(hidUsageForCode('KeyZ'), 0x1d)
  assert.equal(hidUsageForCode('Digit1'), 0x1e)
  assert.equal(hidUsageForCode('Digit0'), 0x27)
  assert.equal(hidUsageForCode('Enter'), 0x28)
  assert.equal(hidUsageForCode('F13'), null)
})

test('stream protocol refuses paths outside the allowlist and answers 503 with no hub', async () => {
  const dir = tmp()
  try {
    const m = createDeviceManager({ stateDir: dir, platform: 'linux', env: {} })
    assert.equal((await m.streamResponse('codeboard-device://hub/api/devices')).status, 404)
    assert.equal((await m.streamResponse('codeboard-device://evil/vendor/serve-sim/helper/abc/stream.mjpeg')).status, 404)
    assert.equal((await m.streamResponse('codeboard-device://hub/vendor/serve-sim/helper/abc/stream.mjpeg')).status, 503)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('stale hub reaping checks PID, start time and command line before killing', async () => {
  const dir = tmp()
  const entryPath = path.join(dir, 'fake-hub-entry.mjs')
  fs.writeFileSync(entryPath, 'setInterval(() => {}, 1000)\n')
  let stale
  let other
  try {
    // A recorded hub from a previous run: same PID, start time and entry path → reaped.
    stale = spawn(process.execPath, [entryPath], { stdio: 'ignore' })
    await new Promise((r) => setTimeout(r, 150))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ pid: stale.pid, port: 1, entryPath, startTime: startTime(stale.pid) }))
    const m = createDeviceManager({ stateDir: dir, platform: 'darwin', env: {} })
    assert.equal(await m.reapStaleHub(), true)
    assert.ok(await waitDead(stale.pid), 'stale hub was stopped')
    assert.equal(fs.existsSync(path.join(dir, 'hub.json')), false)

    // Invalid / negative PIDs are ignored safely.
    fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ pid: -1, port: 1, entryPath, startTime: 'now' }))
    assert.equal(await m.reapStaleHub(), false)

    // A recycled PID (start time differs) is left alone.
    other = spawn(process.execPath, [entryPath], { stdio: 'ignore' })
    await new Promise((r) => setTimeout(r, 150))
    fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ pid: other.pid, port: 1, entryPath, startTime: 'Mon Jan  1 00:00:00 2001' }))
    assert.equal(await m.reapStaleHub(), false)
    assert.ok(alive(other.pid), 'unrelated process survives')

    // A live PID running something else (command line lacks the entry path) is left alone too.
    fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ pid: other.pid, port: 1, entryPath: '/not/our/hub.mjs', startTime: startTime(other.pid) }))
    assert.equal(await m.reapStaleHub(), false)
    assert.ok(alive(other.pid))
  } finally {
    try {
      stale?.kill('SIGKILL')
    } catch {
      /* ignore */
    }
    try {
      other?.kill('SIGKILL')
    } catch {
      /* ignore */
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('agent-device MCP server is pinned to the referenced device and respects the settings toggle', async () => {
  const dir = tmp()
  try {
    const m = createDeviceManager({ stateDir: dir, platform: 'darwin', env: {}, nodePath: '/usr/bin/node-test', nodeEnv: {} })
    const device = { id: '8451610C-0802-40CA-B468-006C96FD2EEB', platform: 'ios', name: 'iPhone 17' }
    const server = m.agentMcpServer({ threadId: 't-1', device })
    assert.ok(server, 'server entry returned')
    assert.equal(server.name, 'agent_device')
    assert.equal(server.command, '/usr/bin/node-test')
    assert.match(server.args[0], /agent-device[\\/]bin[\\/]agent-device\.mjs$/)
    assert.equal(server.args[1], 'mcp')
    const pin = JSON.parse(fs.readFileSync(server.env.AGENT_DEVICE_CONFIG, 'utf8'))
    assert.deepEqual(pin, { devicePin: { platform: 'ios', udid: device.id } })
    assert.equal((fs.statSync(server.env.AGENT_DEVICE_CONFIG).mode & 0o777).toString(8), '600')
    assert.match(server.env.AGENT_DEVICE_SESSION, /^codeboard-[0-9a-f]{20}$/)
    // Same thread + device → same session; another thread gets its own.
    assert.equal(m.agentMcpServer({ threadId: 't-1', device }).env.AGENT_DEVICE_SESSION, server.env.AGENT_DEVICE_SESSION)
    assert.notEqual(m.agentMcpServer({ threadId: 't-2', device }).env.AGENT_DEVICE_SESSION, server.env.AGENT_DEVICE_SESSION)
    assert.equal(m.agentMcpServer({ threadId: 't-1', device: { id: 'bad id; rm -rf', platform: 'ios' } }), null)

    await m.setSettings({ agentsCanDrive: false })
    assert.equal(m.agentMcpServer({ threadId: 't-1', device }), null)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).agentsCanDrive, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('toolchain reports the Android SDK as missing with fix hints when nothing is installed', async () => {
  const home = tmp()
  const stateDir = tmp()
  try {
    const m = createDeviceManager({ stateDir, platform: 'linux', env: {}, homedir: home })
    const tc = await m.toolchain()
    assert.equal(tc.ios.available, false)
    assert.equal(tc.android.available, false)
    assert.equal(tc.android.sdkPath, '')
    assert.match(tc.android.adb.fix, /Android Studio/)
    assert.equal(tc.tools.hub.installed, true)
    assert.equal(tc.tools.hub.version, tc.tools.hub.pinned)
    assert.equal(tc.tools.agentDevice.version, tc.tools.agentDevice.pinned)

    // A manual SDK path with platform-tools and emulator is detected.
    const sdk = path.join(home, 'sdk')
    fs.mkdirSync(path.join(sdk, 'platform-tools'), { recursive: true })
    fs.mkdirSync(path.join(sdk, 'emulator'), { recursive: true })
    fs.writeFileSync(path.join(sdk, 'platform-tools', 'adb'), '')
    fs.writeFileSync(path.join(sdk, 'emulator', 'emulator'), '')
    await m.setSettings({ androidSdkPath: sdk })
    const tc2 = await m.toolchain()
    assert.equal(tc2.android.available, true)
    assert.equal(tc2.android.sdkSource, 'settings')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})
