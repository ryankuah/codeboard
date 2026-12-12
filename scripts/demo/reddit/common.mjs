// Shared bits for the Reddit-post clips: the Kettle coffee site from ~/Reddit, copied into each throwaway project.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'

export const SOURCE = process.env.CODEBOARD_REDDIT_DIR || join(homedir(), 'Reddit')
export const OUT = process.env.CODEBOARD_REDDIT_OUT || join(SOURCE, 'post-media')
export const PORT = 4174

/** Every file under ~/Reddit/<sub>, as { 'sub/rel': Buffer }. */
export function filesFrom(sub) {
  const out = {}
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === '.DS_Store') continue
      const abs = join(dir, name)
      if (statSync(abs).isDirectory()) walk(abs)
      else out[relative(SOURCE, abs)] = readFileSync(abs)
    }
  }
  walk(join(SOURCE, sub))
  return out
}

/** A widget's HTML from the Reddit board, pointed at this recording's dev server. */
export const widgetHtml = (id) => readFileSync(join(SOURCE, '.codeboard', 'elements', id, 'index.html'), 'utf8').replaceAll('4173', String(PORT))

/** A dev server that prints its URL like Vite does, so the terminal shows a clickable link. */
export const DEV_SERVER = `import http from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
const root = 'kettle/site'
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png' }
const port = ${PORT}
http.createServer((req, res) => {
  let f = join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname))
  if (existsSync(f) && statSync(f).isDirectory()) f = join(f, 'index.html')
  if (!existsSync(f)) return res.writeHead(404).end('Not found')
  res.writeHead(200, { 'content-type': types[extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' }).end(readFileSync(f))
}).listen(port, '127.0.0.1', () => {
  console.log('\\n  \\x1b[32m\\x1b[1mKETTLE\\x1b[0m  dev server ready in 84 ms\\n')
  console.log('  \\x1b[32m➜\\x1b[0m  \\x1b[1mLocal\\x1b[0m:   http://localhost:' + port + '/')
})
`
export const PACKAGE_JSON = JSON.stringify({ name: 'kettle', private: true, type: 'module', scripts: { dev: 'node dev.mjs' } }, null, 2) + '\n'

/**
 * The Kettle docs, with the budget's embedded chart removed: the sheet card can't open workbooks that contain
 * charts yet (exceljs throws reading their anchors).
 */
export async function kettleDocs() {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const files = filesFrom('kettle/docs')
  const tmp = mkdtempSync(join(tmpdir(), 'kettle-xlsx-'))
  const fixed = join(tmp, 'budget.xlsx')
  execFileSync('python3', ['-I', '-c', `
import sys, zipfile, re
src, dst = sys.argv[1], sys.argv[2]
zin = zipfile.ZipFile(src); zout = zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED)
for i in zin.infolist():
    n = i.filename
    if n.startswith('xl/drawings/') or n.startswith('xl/charts/'): continue
    d = zin.read(n)
    if n.startswith('xl/worksheets/_rels/'): d = re.sub(rb'<Relationship[^>]*drawing[^>]*/>', b'', d)
    if n.startswith('xl/worksheets/sheet'): d = re.sub(rb'<drawing [^>]*/>', b'', d)
    if n == '[Content_Types].xml': d = re.sub(rb'<Override[^>]*(drawing|chart)[^>]*/>', b'', d)
    zout.writestr(i, d)
zout.close()
`, join(SOURCE, 'kettle', 'docs', 'Launch Budget.xlsx'), fixed])
  files['kettle/docs/Launch Budget.xlsx'] = readFileSync(fixed)
  rmSync(tmp, { recursive: true, force: true })
  return files
}
