// A tiny dev server for the recordings: serves a site folder with live reload (like a real dev server) and a
// waitlist API that stores signups in SQLite. Pages reload when files change, and when they reconnect after the
// server restarts, so a page left open in the iOS Simulator picks up a new recording's server on its own.
//
//   node scripts/demo/site.mjs <dir> [port]   (serve a folder by hand, e.g. to open it in the simulator first)
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, watch, writeFileSync } from 'node:fs'
import http from 'node:http'
import { extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const LIVE = `<script>(()=>{let open=false;const es=new EventSource('/__live');es.onopen=()=>{if(open)location.reload();open=true};es.addEventListener('reload',()=>location.reload())})()</script>`
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' }

export const SITE_FILES = {
  'site/index.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Orbit</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <nav><b>◐ Orbit</b><span>Docs</span><span>Pricing</span></nav>
  <main>
    <p class="kicker">Private beta</p>
    <h1>Ship faster with agents</h1>
    <p class="lede">Orbit plans the change, writes the code and opens the pull request while you review.</p>
    <!-- waitlist -->
  </main>
</body>
</html>
`,
  'site/style.css': `* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #f4f2ff;
  background: radial-gradient(1200px 600px at 70% -10%, #5b3cc4 0%, #1b1033 45%, #0d0a19 100%); min-height: 100vh; }
nav { display: flex; gap: 22px; align-items: center; padding: 22px 32px; color: #b9b1d9; font-size: 14px; }
nav b { color: #fff; margin-right: auto; font-size: 17px; }
main { max-width: 640px; margin: 9vh auto 0; padding: 0 28px; }
.kicker { display: inline-block; margin: 0 0 14px; padding: 4px 11px; border-radius: 999px; font-size: 12px; font-weight: 600;
  letter-spacing: .04em; text-transform: uppercase; color: #d9ccff; background: #ffffff14; border: 1px solid #ffffff22; }
h1 { margin: 0 0 14px; font-size: clamp(34px, 7vw, 58px); line-height: 1.04; letter-spacing: -.03em; }
.lede { margin: 0 0 28px; font-size: 18px; color: #c9c1e8; }
form { display: flex; gap: 10px; flex-wrap: wrap; }
input { flex: 1 1 220px; padding: 13px 15px; border-radius: 11px; border: 1px solid #ffffff2a; background: #ffffff10; color: #fff; font: inherit; }
input::placeholder { color: #a79fc7; }
button { padding: 13px 20px; border: 0; border-radius: 11px; font: 600 16px/1 inherit; color: #1a0f3a; background: #c8b6ff; cursor: pointer; }
.note { margin-top: 12px; font-size: 13px; color: #a79fc7; }
.done { color: #9ff0c4; }
.accent { background: linear-gradient(90deg, #c8b6ff, #7ee0c3); -webkit-background-clip: text; background-clip: text; color: transparent; }
@media (max-width: 480px) { nav span { display: none; } main { margin-top: 6vh; } }
`,
}

/** Create the SQLite file the waitlist API writes to. */
export function initWaitlistDb(dbPath, seed = []) {
  mkdirSync(resolve(dbPath, '..'), { recursive: true })
  const rows = seed.map(([email, ago]) => `INSERT INTO signups(email, created_at) VALUES('${email}', datetime('now', '-${ago} minutes'));`).join('')
  execFileSync('sqlite3', [dbPath, `CREATE TABLE IF NOT EXISTS signups(id INTEGER PRIMARY KEY, email TEXT NOT NULL, created_at TEXT NOT NULL);${rows}`])
}

export function startSite({ dir, port = 5173, db }) {
  const clients = new Set()
  let timer
  const watcher = watch(dir, { recursive: true }, () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      for (const res of clients) res.write('event: reload\ndata: 1\n\n')
    }, 120)
  })
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    if (url.pathname === '/__live') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
      res.write(': hi\n\n')
      clients.add(res)
      req.on('close', () => clients.delete(res))
      return
    }
    if (url.pathname === '/api/waitlist' && req.method === 'POST') {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        try {
          const email = String(JSON.parse(body).email || '').trim()
          if (!/^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(email) || !db) throw new Error('bad email')
          execFileSync('sqlite3', [db, `INSERT INTO signups(email, created_at) VALUES('${email}', datetime('now'));`])
          res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' }).end('{"ok":false}')
        }
      })
      return
    }
    let pathname
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      return res.writeHead(400).end('Bad request')
    }
    const rootDir = resolve(dir)
    let file = resolve(rootDir, `.${pathname}`)
    const relPath = relative(rootDir, file)
    if (relPath.startsWith('..') || relPath.includes('\0')) return res.writeHead(403).end('Forbidden')
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html')
    if (!existsSync(file)) return res.writeHead(404).end('Not found')
    let data = readFileSync(file)
    const type = TYPES[extname(file)] || 'application/octet-stream'
    if (type.startsWith('text/html')) data = Buffer.from(data.toString('utf8').replace('</body>', `${LIVE}</body>`))
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(data)
  })
  // Listen on IPv4 and IPv6 loopback: browsers may try either for "localhost".
  const server6 = http.createServer((req, res) => server.emit('request', req, res))
  const listen = (srv, host) =>
    new Promise((ok, fail) => {
      srv.once('error', fail)
      srv.listen(port, host, ok)
    })
  return listen(server, '127.0.0.1')
    .then(() => listen(server6, '::1').catch(() => {}))
    .then(() => ({
      url: `http://localhost:${port}`,
      close: () => {
        clearTimeout(timer)
        watcher.close()
        for (const r of clients) r.end()
        return Promise.all([new Promise((done) => server.close(done)), new Promise((done) => server6.close(() => done()))])
      },
    }))
}

// CLI: serve a folder by hand.
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const dir = resolve(process.argv[2] || '.')
  if (!existsSync(join(dir, 'index.html'))) {
    mkdirSync(dir, { recursive: true })
    for (const [rel, text] of Object.entries(SITE_FILES)) writeFileSync(join(dir, rel.replace(/^site\//, '')), text)
  }
  const s = await startSite({ dir, port: Number(process.argv[3] || 5173) })
  console.log(`Serving ${dir} at ${s.url}`)
}
