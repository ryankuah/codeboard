// Serves the plan's images and HTML visuals to the canvas. Visuals are written by agents, so they run
// in an isolated frame with no network, no access to the app, and no other files.
const { protocol } = require('electron')
const { blob, isAsset } = require('./plan.cjs')
const { readBoardAsset, isBoardAsset } = require('./board.cjs')

const SCHEME = 'plan-asset'
const BOARD_SCHEME = 'board-asset'
const TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', svg: 'image/svg+xml', html: 'text/html; charset=utf-8',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/x-m4v', ogv: 'video/ogg',
}
const CSP = {
  html: "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'; sandbox allow-scripts",
  boardHtml: "default-src 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; img-src https: http: data: blob:; font-src data: https:; media-src https: http: data: blob:; connect-src https: http: ws: wss:; form-action 'none'; base-uri 'none'; sandbox allow-scripts allow-forms",
  image: "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
  video: "default-src 'none'; media-src 'self' data: blob:; sandbox",
}

// The app's look, offered to visuals as variables. Frame height follows the content.
const BASE = `<!doctype html><meta charset="utf-8"><style>
:root { color-scheme: dark; --background: #1c1d20; --foreground: #eeeff1; --card: #242528; --card-foreground: #eeeff1;
  --muted: #2a2b2f; --muted-foreground: #96979e; --border: #38393f; --ring: #f2ab74; --primary: #f2ab74; --primary-foreground: #26211d;
  --accent: #332a24; --accent-foreground: #f0c29f; --destructive: #e5736b; --warning: #e0b050; --success: #7fb685; --info: #7aa8dd;
  --code-background: #141517; --radius: 8px; --font-sans: -apple-system, BlinkMacSystemFont, sans-serif; --font-mono: ui-monospace, Menlo, monospace;
  --chart-1: #f2ab74; --chart-2: #7aa8dd; --chart-3: #7fb685; --chart-4: #c99be0; --chart-5: #e0c45c; --chart-6: #e58a9b; }
* { box-sizing: border-box; }
html { padding: 8px; background: transparent; color: var(--foreground); font: 13px/1.5 var(--font-sans); overflow-wrap: anywhere; }
body { margin: 0; }
img, svg, canvas, video { max-width: 100%; }
</style><script>(() => {
  const root = document.documentElement, post = (data) => parent.postMessage({ codeboard: true, ...data }, '*')
  let last, reqSeq = 0
  const pending = new Map()
  addEventListener('message', (e) => {
    if (!e.data?.codeboardReply) return
    const p = pending.get(e.data.id)
    if (!p) return
    pending.delete(e.data.id)
    if (e.data.ok) p.resolve(e.data.value)
    else p.reject(new Error(e.data.error || 'Request failed'))
  })
  window.codeboard = {
    peek(targetId, label) { post({ peek: String(targetId || ''), label: label ? String(label) : '' }) },
    fetch(url, opts = {}) {
      const id = ++reqSeq
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        post({ proxyFetch: { id, url: String(url || ''), method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body } })
      })
    },
  }
  const measure = () => {
    const height = Math.ceil(Math.max(root.getBoundingClientRect().height, (document.body?.scrollHeight ?? 0) + 16))
    if (height !== last) post({ height: last = height })
  }
  new ResizeObserver(measure).observe(root)
  addEventListener('load', measure)
  addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return
    e.preventDefault()
    post({ zoom: e.deltaY, x: e.clientX / innerWidth, y: e.clientY / innerHeight })
  }, { passive: false })
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.defaultPrevented) post({ escape: true }) })
})()</script>
`

/** Call before the app is ready. */
function registerAssets() {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true } },
    { scheme: BOARD_SCHEME, privileges: { standard: true, secure: true } },
  ])
}

function boardAssetResponse(url) {
  try {
    const parsed = new URL(url)
    const boardId = decodeURIComponent(parsed.hostname || '')
    const parts = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    const name = parts.length === 1 ? parts[0] : ''
    const type = TYPES[name?.split('.').pop().toLowerCase()]
    if (!boardId || !type || !isBoardAsset(name)) return new Response(null, { status: 404 })
    const html = type.startsWith('text/html')
    const video = type.startsWith('video/')
    const content = readBoardAsset(boardId, name)
    return new Response(html ? Buffer.concat([Buffer.from(BASE), content]) : content, {
      headers: {
        'content-type': type, 'content-security-policy': CSP[html ? 'boardHtml' : video ? 'video' : 'image'],
        'x-content-type-options': 'nosniff', 'x-dns-prefetch-control': 'off', 'cache-control': 'no-store',
      },
    })
  } catch {
    return new Response(null, { status: 404 })
  }
}

function assetResponse(url) {
  try {
    const [, project, id, name, ...rest] = new URL(url).pathname.split('/').map(decodeURIComponent)
    const type = TYPES[name?.split('.').pop().toLowerCase()]
    if (!type || rest.length || !isAsset(name)) return new Response(null, { status: 404 })
    const html = type.startsWith('text/html')
    const content = blob(project, id)
    return new Response(html ? Buffer.concat([Buffer.from(BASE), content]) : content, {
      headers: {
        'content-type': type, 'content-security-policy': CSP[html ? 'html' : 'image'],
        'x-content-type-options': 'nosniff', 'x-dns-prefetch-control': 'off', 'cache-control': 'no-store',
      },
    })
  } catch {
    return new Response(null, { status: 404 })
  }
}

function serveAssets() {
  protocol.handle(SCHEME, (request) => assetResponse(request.url))
  protocol.handle(BOARD_SCHEME, (request) => boardAssetResponse(request.url))
}

module.exports = { registerAssets, serveAssets, assetResponse, boardAssetResponse, SCHEME, BOARD_SCHEME }
