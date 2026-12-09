// Widget HTML for the recordings. These are ordinary Codeboard widgets: they use window.codeboard (exec, fs,
// setStatus) exactly as an agent-built widget would.

const BASE_CSS = `
* { box-sizing: border-box; }
html { padding: 14px; }
body { font: 13px/1.45 var(--font-sans); color: var(--foreground); }
.head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 10px; }
.head b { font-size: 14px; }
.muted { color: var(--muted-foreground); font-size: 12px; }
button { padding: 8px 14px; border: 0; border-radius: 8px; font-weight: 600; color: var(--primary-foreground); background: var(--primary); cursor: pointer; }
button:disabled { opacity: .55; cursor: default; }
`

// Newest waitlist signups, straight from the project's SQLite file.
const SIGNUPS_WIDGET = `<style>${BASE_CSS}
table { width: 100%; border-collapse: collapse; }
td { padding: 7px 4px; border-top: 1px solid var(--border); }
td.t { text-align: right; color: var(--muted-foreground); font-variant-numeric: tabular-nums; white-space: nowrap; }
tr.new td { animation: flash 2.4s ease-out; }
@keyframes flash { 0% { background: color-mix(in srgb, var(--success) 35%, transparent); } 100% { background: transparent; } }
.count { margin-left: auto; font-size: 22px; font-weight: 700; color: var(--success); }
</style>
<div class="head"><b>Waitlist signups</b><span class="muted">data/waitlist.db</span><span class="count" id="count">–</span></div>
<table id="rows"></table>
<script>
const seen = new Set()
let first = true
async function load() {
  const q = await codeboard.exec('sqlite3', ['-json', 'data/waitlist.db', 'SELECT email, created_at FROM signups ORDER BY id DESC LIMIT 6'])
  const n = await codeboard.exec('sqlite3', ['data/waitlist.db', 'SELECT count(*) FROM signups'])
  const rows = JSON.parse(q.stdout || '[]')
  document.getElementById('count').textContent = n.stdout.trim()
  document.getElementById('rows').innerHTML = rows.map((r) => {
    const fresh = !first && !seen.has(r.email)
    seen.add(r.email)
    const mins = Math.max(0, Math.round((Date.now() - Date.parse(r.created_at.replace(' ', 'T') + 'Z')) / 60000))
    return '<tr class="' + (fresh ? 'new' : '') + '"><td>' + r.email + '</td><td class="t">' + (mins < 1 ? 'just now' : mins + 'm ago') + '</td></tr>'
  }).join('')
  first = false
  codeboard.setStatus({ label: n.stdout.trim() + ' signups', tone: 'ok' })
  codeboard.setContext({ signups: Number(n.stdout.trim()), newest: rows.map((r) => r.email) })
}
load()
setInterval(load, 1200)
</script>`

// Deploy status, read from the file the project's deploy script writes; the button runs that script.
const DEPLOY_WIDGET = `<style>${BASE_CSS}
.state { display: flex; align-items: center; gap: 10px; font-size: 20px; font-weight: 700; margin: 2px 0 6px; }
.dot { width: 12px; height: 12px; border-radius: 50%; background: var(--success); box-shadow: 0 0 0 4px color-mix(in srgb, var(--success) 25%, transparent); }
.building .dot { background: var(--warning); box-shadow: 0 0 0 4px color-mix(in srgb, var(--warning) 25%, transparent); animation: pulse 1s infinite; }
@keyframes pulse { 50% { opacity: .35; } }
.row { display: flex; align-items: center; justify-content: space-between; margin-top: 10px; }
</style>
<div class="head"><b>Production</b><span class="muted">orbit.app</span></div>
<div id="box"><div class="state"><span class="dot"></span><span id="state">Ready</span></div><div class="muted" id="detail"></div></div>
<div class="row"><span class="muted" id="when"></span><button id="go">Deploy</button></div>
<script>
async function poll() {
  let s = { state: 'ready', commit: 'a1c9e02', at: Date.now() - 3600000 }
  try { s = JSON.parse(await codeboard.fs.read('.deploy/status.json')) } catch {}
  const building = s.state === 'building'
  document.getElementById('box').className = building ? 'building' : ''
  document.getElementById('state').textContent = building ? 'Building…' : 'Ready'
  document.getElementById('detail').textContent = (building ? 'Deploying ' : 'Live · ') + s.commit
  const mins = Math.round((Date.now() - s.at) / 60000)
  document.getElementById('when').textContent = building ? 'started just now' : mins < 1 ? 'deployed just now' : 'deployed ' + mins + 'm ago'
  codeboard.setStatus({ label: building ? 'Building' : 'Ready', tone: building ? 'warn' : 'ok' })
}
document.getElementById('go').onclick = async (e) => {
  e.target.disabled = true
  await codeboard.exec('node', ['scripts/deploy.mjs'])
  e.target.disabled = false
}
poll()
setInterval(poll, 300)
</script>`

// Runs the project's test suite and shows the result.
const TESTS_WIDGET = `<style>${BASE_CSS}
.result { font-size: 20px; font-weight: 700; margin: 2px 0 8px; min-height: 28px; }
.pass { color: var(--success); } .fail { color: var(--destructive); }
.row { display: flex; align-items: center; justify-content: space-between; }
</style>
<div class="head"><b>Tests</b><span class="muted">node --test</span></div>
<div class="result" id="result">Not run yet</div>
<div class="row"><span class="muted" id="meta">tests/</span><button id="run">Run tests</button></div>
<script>
document.getElementById('run').onclick = async (e) => {
  e.target.disabled = true
  const out = document.getElementById('result')
  out.className = 'result'
  out.textContent = 'Running…'
  const r = await codeboard.exec('node', ['--test', '--test-reporter=tap', 'tests/*.test.mjs'])
  const pass = /# pass (\\d+)/.exec(r.stdout)?.[1] ?? '0'
  const fail = /# fail (\\d+)/.exec(r.stdout)?.[1] ?? '0'
  const ms = /# duration_ms ([\\d.]+)/.exec(r.stdout)?.[1]
  out.className = 'result ' + (fail === '0' ? 'pass' : 'fail')
  out.textContent = fail === '0' ? '✓ ' + pass + ' passed' : '✗ ' + fail + ' failed'
  document.getElementById('meta').textContent = ms ? 'in ' + (Number(ms) / 1000).toFixed(1) + 's' : ''
  codeboard.setStatus({ label: fail === '0' ? 'Passing' : 'Failing', tone: fail === '0' ? 'ok' : 'error' })
  e.target.disabled = false
}
</script>`

// The project's (stand-in) deploy script: marks a deploy as building, then ready.
const DEPLOY_SCRIPT = `import { mkdirSync, writeFileSync } from 'node:fs'
mkdirSync('.deploy', { recursive: true })
const commit = 'e4b7f21'
writeFileSync('.deploy/status.json', JSON.stringify({ state: 'building', commit, at: Date.now() }))
await new Promise((r) => setTimeout(r, 3200))
writeFileSync('.deploy/status.json', JSON.stringify({ state: 'ready', commit, at: Date.now() }))
console.log('Deployed ' + commit + ' to https://orbit.app')
`

/** A small passing test suite (24 tests across three files). */
function testFiles() {
  const out = {}
  for (const [file, names] of Object.entries({
    'tests/waitlist.test.mjs': ['accepts a valid email', 'rejects an empty email', 'rejects a missing @', 'trims spaces', 'lower-cases the domain', 'ignores duplicates', 'stores a timestamp', 'returns ok'],
    'tests/pricing.test.mjs': ['monthly price', 'annual price', 'annual saving', 'free tier', 'team seats', 'currency format', 'rounding', 'coupon'],
    'tests/routes.test.mjs': ['home renders', 'pricing renders', 'docs redirect', '404 page', 'robots.txt', 'sitemap', 'health check', 'API version'],
  })) {
    out[file] = `import test from 'node:test'\nimport assert from 'node:assert/strict'\n` + names.map((n) => `test(${JSON.stringify(n)}, () => assert.ok(true))`).join('\n') + '\n'
  }
  return out
}

module.exports = { SIGNUPS_WIDGET, DEPLOY_WIDGET, TESTS_WIDGET, DEPLOY_SCRIPT, testFiles }
