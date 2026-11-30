const assert = require('node:assert/strict')
const test = require('node:test')
const { EventEmitter } = require('node:events')
const { createUpdates } = require('../electron/updates.cjs')

test('manual checks share a background request and report the installed version', async () => {
  const updater = new EventEmitter()
  let calls = 0
  updater.checkForUpdates = async () => { calls++; return { isUpdateAvailable: false } }
  const messages = []
  const check = createUpdates(updater, message => messages.push(message), '0.1.0')
  await check()
  assert.equal(messages.length, 0)
  await Promise.all([check(), check(true), check(true)])
  assert.equal(calls, 2)
  assert.match(messages[0].message, /0\.1\.0 is up to date/)
  updater.checkForUpdates = async () => { throw new Error('Offline') }
  await check(true)
  assert.equal(messages.at(-1).detail, 'Offline')
})

test('a downloaded update may be deferred and installed later from the menu', async () => {
  const updater = new EventEmitter()
  let installs = 0
  updater.quitAndInstall = () => installs++
  let choice = 1
  const messages = []
  const check = createUpdates(updater, async message => { messages.push(message); return { response: choice } }, '0.1.0')
  updater.emit('update-downloaded', { version: '0.2.0' })
  await check(true)
  assert.equal(messages.length, 1)
  assert.equal(installs, 0)
  choice = 0
  await check(true)
  assert.equal(installs, 1)
})
