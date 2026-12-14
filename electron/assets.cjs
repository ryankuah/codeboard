// Serves a board's images, videos and HTML elements from the project's .codeboard/ folder.
// HTML elements run in an isolated iframe and talk to the app exclusively via window.codeboard postMessage.
const { protocol } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { Readable } = require('node:stream')
const { boardAssetPath, projectMediaPath, readBoardElementFile, readInlineWidget, isBoardAsset } = require('./board.cjs')

const BOARD_SCHEME = 'board-asset'
const TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp', svg: 'image/svg+xml', html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/x-m4v', ogv: 'video/ogg',
}
const CSP = {
  boardHtml: "default-src 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; img-src 'self' board-asset: https: http: data: blob:; font-src data: https:; media-src 'self' board-asset: https: http: data: blob:; connect-src https: http: ws: wss:; form-action 'none'; base-uri 'none'; sandbox allow-scripts allow-forms allow-downloads",
  image: "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; sandbox",
  video: "default-src 'none'; media-src 'self' data: blob:; sandbox",
  plain: "default-src 'none'; sandbox",
}

// The app's look and capability SDK, injected into served HTML elements.
const WIDGET_HEAD = `<!doctype html><meta charset="utf-8"><script>
  // Widget selections live in an isolated frame. Only forward the highlighted passage, never a prompt.
  addEventListener('contextmenu', (e) => {
    if (!e.isTrusted) return
    const el = e.target
    const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
    if (field && (el.type === 'password' || el.selectionStart == null)) return
    const text = field ? el.value.slice(el.selectionStart, el.selectionEnd) : getSelection()?.toString()
    if (!text?.trim()) return
    e.preventDefault()
    e.stopImmediatePropagation()
    parent.postMessage({ codeboard: true, forkSelection: text }, '*')
  }, true)
</script><style>codeboard-card { display:block; min-width:0; height:320px; overflow:hidden; color:var(--muted-foreground); }
codeboard-card[kind="thread"] { height:440px; }
codeboard-card::before { content:"Card unavailable"; }
</style><script>(() => {
  const root = document.documentElement, post = data => parent.postMessage({ codeboard:true, ...data }, '*')
  // The frame only describes rectangles. Native editors, conversations and input stay in the host.
  let scheduled = false, previous = ''
  const schedule = () => {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      const cardSlots = Array.from(document.querySelectorAll('codeboard-card')).slice(0, 32).map(el => {
        const { x, y, width: w, height: h } = el.getBoundingClientRect()
        let left = 0, top = 0, right = innerWidth, bottom = innerHeight
        for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
          const style = getComputedStyle(p)
          if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
          const rect = p.getBoundingClientRect()
          if (style.overflowX !== 'visible') { left = Math.max(left, rect.left); right = Math.min(right, rect.right) }
          if (style.overflowY !== 'visible') { top = Math.max(top, rect.top); bottom = Math.min(bottom, rect.bottom) }
        }
        return { x, y, w, h, left, top, right, bottom,
          id: el.getAttribute('card-id'), key: el.getAttribute('key'), kind: el.getAttribute('kind'),
          title: el.title, body: el.textContent.slice(0, 65536) }
      })
      const signature = JSON.stringify(cardSlots)
      if (previous !== signature) post({ cardSlots })
      previous = signature
    })
  }
  const sizes = new ResizeObserver(schedule)
  customElements.define('codeboard-card', class extends HTMLElement {
    connectedCallback() { sizes.observe(this); schedule() }
    disconnectedCallback() { sizes.unobserve(this); schedule() }
  })
  new MutationObserver(() => { if (previous && previous !== '[]') schedule() })
    .observe(root, { subtree: true, attributes: true, childList: true, characterData: true })
  sizes.observe(root)
  addEventListener('scroll', schedule, true)
  addEventListener('resize', schedule)
  addEventListener('load', schedule)
  window.codeboard = {
    embedCard(container, options) {
      const el = document.createElement('codeboard-card')
      const opts = typeof options === 'string' ? { cardId: options } : options
      for (const key of ['cardId', 'key', 'kind', 'title']) {
        if (opts[key]) el.setAttribute(key === 'cardId' ? 'card-id' : key, opts[key])
      }
      if (opts.text) el.textContent = opts.text
      container.append(el)
      return el
    },
  }
})()</script>`
const BASE = `${WIDGET_HEAD}<style>
:root { color-scheme: dark; --background: #141517; --foreground: #eeeff1; --card: #1d1e22; --card-foreground: #eeeff1;
  --muted: #26272c; --muted-foreground: #96979e; --border: #38393f; --ring: #f2ab74; --primary: #f2ab74; --primary-foreground: #26211d;
  --accent: #332a24; --accent-foreground: #f0c29f; --destructive: #e5736b; --warning: #e0b050; --success: #7fb685; --info: #7aa8dd;
  --code-background: #111215; --radius: 8px; --font-sans: -apple-system, BlinkMacSystemFont, sans-serif; --font-mono: ui-monospace, Menlo, monospace;
  --chart-1: #f2ab74; --chart-2: #7aa8dd; --chart-3: #7fb685; --chart-4: #c99be0; --chart-5: #e0c45c; --chart-6: #e58a9b; }
* { box-sizing: border-box; }
html { padding: 10px; background: transparent; color: var(--foreground); font: 13px/1.5 var(--font-sans); overflow-wrap: anywhere; }
body { margin: 0; background: transparent; color: var(--foreground); }
a { color: var(--info); }
img, svg, canvas, video { max-width: 100%; }
button, input, select, textarea { font: inherit; color: inherit; }
</style><script>(() => {
  const root = document.documentElement, post = (data) => parent.postMessage({ codeboard: true, ...data }, '*')
  let last, reqSeq = 0
  const pending = new Map()
  addEventListener('message', (e) => {
    if (e.source !== parent) return
    // Inactive widgets leave clicks to the board. Scroll the pane at the gesture's starting point.
    if (e.data?.codeboardWheel) {
      const { x, y, dx, dy } = e.data.codeboardWheel
      for (let el = document.elementFromPoint(x, y); el && el !== root; el = el.parentElement) {
        const style = getComputedStyle(el)
        if ((el.scrollHeight > el.clientHeight && /auto|scroll/.test(style.overflowY)) ||
            (el.scrollWidth > el.clientWidth && /auto|scroll/.test(style.overflowX))) {
          el.scrollBy(dx, dy)
          return
        }
      }
      window.scrollBy(dx, dy)
      return
    }
    if (!e.data?.codeboardReply) return
    const p = pending.get(e.data.id)
    if (!p) return
    pending.delete(e.data.id)
    if (e.data.ok) p.resolve(e.data.value)
    else p.reject(new Error(e.data.error || 'Request failed'))
  })
  const rpc = (kind, payload) => {
    const id = ++reqSeq
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      post({ rpc: { id, kind, payload } })
    })
  }
  Object.assign(window.codeboard, {
    peek(targetId, label) { post({ peek: String(targetId || ''), label: label ? String(label) : '' }) },
    setContext(context) { post({ context }) },
    setStatus(status) { post({ status }) },
    askAgent(prompt) { post({ askAgent: typeof prompt === 'string' ? prompt : '' }) },
    fetch(url, opts = {}) {
      return rpc('fetch', { url: String(url || ''), method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body })
    },
    state: {
      get() { return rpc('state:get', {}) },
      set(value) { return rpc('state:set', { state: value }) },
    },
    fs: {
      list(relPath = '.') { return rpc('fs', { op: 'list', relPath }) },
      read(relPath) { return rpc('fs', { op: 'read', relPath }) },
      write(relPath, content) { return rpc('fs', { op: 'write', relPath, content }) },
      mkdir(relPath) { return rpc('fs', { op: 'mkdir', relPath }) },
      delete(relPath) { return rpc('fs', { op: 'delete', relPath }) },
    },
    exec(command, args) {
      return rpc('exec', { command: String(command || ''), ...(Array.isArray(args) ? { args } : {}) })
    },
  })
  const measure = () => {
    const height = Math.ceil(Math.max(root.getBoundingClientRect().height, (document.body?.scrollHeight ?? 0) + 20))
    if (height !== last) post({ height: last = height })
  }
  new ResizeObserver(measure).observe(root)
  addEventListener('load', measure)
  setTimeout(measure, 120)
})()</script>
`
const BASE_BUF = Buffer.from(BASE)
const INLINE_HEAD_BUF = Buffer.from(WIDGET_HEAD)

/** Call before the app is ready. */
function registerAssets() {
  protocol.registerSchemesAsPrivileged([
    { scheme: BOARD_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  ])
}

function boardAssetResponse(url, rangeHeader) {
  try {
    const parsed = new URL(url)
    const boardId = decodeURIComponent(parsed.hostname || '')
    const parts = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    if (!boardId || !parts.length) return new Response(null, { status: 404 })

    let content
    let file
    let name
    let inline = false
    if (parts.length === 2 && parts[0] === 'widgets') {
      // An inline reply widget: the renderer's page already carries its own small SDK, so no BASE.
      name = parts[1]
      content = readInlineWidget(name)
      inline = true
    } else if (parts.length === 1) {
      // A board asset by file name, else an image or video in the project folder by path (replies, docs).
      name = parts[0]
      try {
        if (!isBoardAsset(name)) throw new Error('not an asset name')
        file = boardAssetPath(boardId, name)
      } catch {
        file = projectMediaPath(boardId, name)
      }
    } else if (parts.length === 3 && parts[0] === 'elements') {
      const elementId = parts[1]
      name = parts[2]
      content = readBoardElementFile(boardId, elementId, name)
    } else {
      return new Response(null, { status: 404 })
    }

    const type = TYPES[path.extname(name || '').slice(1).toLowerCase()]
    if (!type) return new Response(null, { status: 404 })
    const html = type.startsWith('text/html')
    const video = type.startsWith('video/')
    const image = type.startsWith('image/')
    const baseHeaders = {
      'content-type': type,
      'content-security-policy': CSP[html ? 'boardHtml' : video ? 'video' : image ? 'image' : 'plain'],
      'x-content-type-options': 'nosniff',
      'x-dns-prefetch-control': 'off',
      'cache-control': 'no-store',
    }
    // Videos are streamed by range (a player asks for many), everything else is read whole.
    if (video && file) {
      const total = fs.statSync(file).size
      const m = typeof rangeHeader === 'string' && /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
      if (m) {
        if (!m[1] && !m[2]) {
          return new Response(null, { status: 416, headers: { 'content-range': `bytes */${total}` } })
        }
        let start
        let end
        if (m[1]) {
          start = Number.parseInt(m[1], 10)
          end = m[2] ? Math.min(total - 1, Number.parseInt(m[2], 10)) : total - 1
        } else {
          const suffix = Number.parseInt(m[2], 10)
          start = Math.max(0, total - suffix)
          end = total - 1
        }
        if (!total || Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
          return new Response(null, { status: 416, headers: { 'content-range': `bytes */${total}` } })
        }
        return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), {
          status: 206,
          headers: {
            ...baseHeaders,
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${total}`,
            'content-length': String(end - start + 1),
          },
        })
      }
      return new Response(Readable.toWeb(fs.createReadStream(file)), {
        status: 200,
        headers: {
          ...baseHeaders,
          'accept-ranges': 'bytes',
          'content-length': String(total),
        },
      })
    }
    if (file) content = fs.readFileSync(file)
    return new Response(html ? Buffer.concat([inline ? INLINE_HEAD_BUF : BASE_BUF, content]) : content, {
      headers: baseHeaders,
    })
  } catch {
    return new Response(null, { status: 404 })
  }
}

function serveAssets() {
  protocol.handle(BOARD_SCHEME, (request) => boardAssetResponse(request.url, request.headers?.get?.('range') ?? undefined))
}

module.exports = { registerAssets, serveAssets, boardAssetResponse, BOARD_SCHEME }
