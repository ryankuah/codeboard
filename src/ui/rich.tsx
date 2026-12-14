// Read-only renderer for Markdown/HTML replies and reasoning traces: tables, images, video,
// charts (bar, timeline, flow), sandboxed live widgets, file links, and section references.
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useWidgetLayout } from './widget-cards'
import { useForkSelection } from './card-selection'
import { Lexer } from 'marked'
import { ArrowRight, Code2, ExternalLink, LayoutPanelTop, Maximize2, Play, RefreshCw, X } from 'lucide-react'
import { ensureHtmlBody, parseVideoUrl, sectionIdFromHref } from '../core/html'
import { cardIdFromLink } from '../core/links'
import { boardStore, openExternalUrl, openFilePath } from './bridge'

type RenderEnv = {
  boardId: string
  codebasePath?: string
  inCodeBlock?: boolean
  exists: (id: string) => boolean
  titleOf: (id: string) => string | undefined
  onOpenSection?: (id: string) => void
  onOpenExternal?: (url: string) => void
  /** Open a card linked as codeboard://card/<id>. */
  onOpenCard?: (id: string) => void
}

const FILE_PATH_RE = /(?<![A-Za-z0-9_:/])((?:\/[\w.@+-]+(?:\/[\w.@+-]+)*|(?:[\w.-]+\/)+[\w.@+-]+)\.(?:ts|tsx|js|jsx|cjs|mjs|json|css|scss|html|md|py|go|rs|rb|java|kt|swift|c|cpp|h|hpp|sh|yaml|yml|toml|sql))(?::(\d+(?:-\d+)?))?\b/g

function resolveFilePath(rawPath: string, codebasePath?: string): string {
  if (rawPath.startsWith('/')) return rawPath
  if (!codebasePath) return rawPath
  return `${codebasePath.replace(/\/+$/, '')}/${rawPath.replace(/^\.\//, '')}`
}

function linkifyFilePaths(text: string, env: RenderEnv, keyPrefix: React.Key): React.ReactNode {
  if (!text || env.inCodeBlock) return text
  FILE_PATH_RE.lastIndex = 0
  if (!FILE_PATH_RE.test(text)) return text
  FILE_PATH_RE.lastIndex = 0
  const out: React.ReactNode[] = []
  let last = 0
  let match: RegExpExecArray | null
  let idx = 0
  while ((match = FILE_PATH_RE.exec(text)) !== null) {
    if (match.index > last) out.push(text.slice(last, match.index))
    const rawPath = match[1]
    const lineSpec = match[2]
    const display = lineSpec ? `${rawPath}:${lineSpec}` : rawPath
    const absPath = resolveFilePath(rawPath, env.codebasePath)
    out.push(
      <button
        key={`${String(keyPrefix)}-fp-${idx++}`}
        type="button"
        className="clink clink-file"
        title={`Open ${absPath}${lineSpec ? `:${lineSpec}` : ''}`}
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          void openFilePath(absPath)
        }}
      >
        {display}
      </button>,
    )
    last = FILE_PATH_RE.lastIndex
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

const CHART_COLORS = ['#f2ab74', '#6cb8f0', '#7fb685', '#c89bf2', '#e0c45c', '#e58a9b']

const ALLOWED_HTML_TAGS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'code',
  'pre',
  'blockquote',
  'hr',
  'br',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'span',
  'div',
  'small',
  'mark',
  'sub',
  'sup',
  'details',
  'summary',
])

const WIDGET_HOST_PREAMBLE = `<style>
:root {
  color-scheme: dark;
  --background: #141517; --foreground: #eceef2; --card: #1d1e22; --card-foreground: #eceef2;
  --muted: #26272c; --muted-foreground: #9699a3; --border: #32343c; --ring: #f2ab74;
  --primary: #f2ab74; --primary-foreground: #26211d; --accent: #2c241d; --accent-foreground: #f2c39d;
  --destructive: #e5736b; --warning: #e0b050; --success: #7fb685; --info: #6cb8f0;
  --code-background: #111215; --radius: 8px;
  --font-sans: "Geist Variable", -apple-system, BlinkMacSystemFont, sans-serif;
  --font-mono: "IBM Plex Mono", ui-monospace, Menlo, monospace;
  --chart-1: #f2ab74; --chart-2: #6cb8f0; --chart-3: #7fb685; --chart-4: #c89bf2; --chart-5: #e0c45c; --chart-6: #e58a9b;
}
* { box-sizing: border-box; }
html { padding: 8px; background: transparent; color: var(--foreground); font: 13px/1.5 var(--font-sans); overflow-wrap: anywhere; }
body { margin: 0; background: transparent; color: var(--foreground); }
a { color: var(--info); }
img, svg, canvas, video { max-width: 100%; }
button, input, select { font: inherit; color: inherit; }
</style><script>(() => {
  const root = document.documentElement;
  const post = (data) => parent.postMessage({ codeboard: true, ...data }, '*');
  let last, reqSeq = 0;
  const pending = new Map();
  addEventListener('message', (e) => {
    if (!e.data || !e.data.codeboardReply) return;
    const p = pending.get(e.data.id);
    if (!p) return;
    pending.delete(e.data.id);
    if (e.data.ok) p.resolve(e.data.value);
    else p.reject(new Error(e.data.error || 'Request failed'));
  });
  window.codeboard = { ...window.codeboard,
    peek(targetId, label) { post({ peek: String(targetId || ''), label: label ? String(label) : '' }); },
    fetch(url, opts = {}) {
      const id = ++reqSeq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        post({ proxyFetch: { id, url: String(url || ''), method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body } });
      });
    },
  };
  const measure = () => {
    const h = Math.ceil(Math.max(root.getBoundingClientRect().height, (document.body ? document.body.scrollHeight : 0) + 16));
    if (h !== last) post({ height: last = h });
  };
  new ResizeObserver(measure).observe(root);
  addEventListener('load', measure);
  setTimeout(measure, 120);
})();</script>`

export function resolveAssetUrl(boardId: string, src: string): string {
  const clean = (src || '').trim()
  if (!clean) return ''
  if (/^(?:https?:|data:|blob:|board-asset:)/i.test(clean)) return clean
  return `board-asset://${encodeURIComponent(boardId)}/${encodeURIComponent(clean)}`
}

function LiveHtmlWidget({
  boardId,
  title,
  asset,
  code,
  initialHeight = 220,
  onOpenSection,
}: {
  boardId: string
  title: string
  asset?: string
  code?: string
  initialHeight?: number
  onOpenSection?: (id: string) => void
}) {
  const [height, setHeight] = useState(Math.max(100, Math.min(820, initialHeight || 220)))
  const [large, setLarge] = useState(false)
  const [showCode, setShowCode] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const frameRef = useRef<HTMLIFrameElement>(null)
  const fork = useForkSelection()
  const largeFrameRef = useRef<HTMLIFrameElement>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    function onMsg(event: MessageEvent) {
      const inlineWin = frameRef.current?.contentWindow
      const largeWin = largeFrameRef.current?.contentWindow
      const win = event.source === inlineWin ? inlineWin : event.source === largeWin ? largeWin : null
      if (!win || !event.data?.codeboard) return
      if (typeof event.data.forkSelection === 'string') {
        if (win === largeWin) dialogRef.current?.close()
        const messageId = frameRef.current?.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId
        fork?.(event.data.forkSelection, messageId)
        return
      }
      if (win === inlineWin && typeof event.data.height === 'number' && event.data.height > 0) {
        setHeight(Math.min(Math.max(event.data.height, 90), 820))
      }
      if (typeof event.data.peek === 'string' && event.data.peek.trim()) onOpenSection?.(event.data.peek.trim())
      if (event.data.proxyFetch && typeof event.data.proxyFetch.id === 'number') {
        const req = event.data.proxyFetch
        const reply = (data: Record<string, unknown>) => {
          try {
            if (!win.closed) win.postMessage({ codeboardReply: true, id: req.id, ...data }, '*')
          } catch {
            /* frame navigated or detached */
          }
        }
        void (async () => {
          try {
            if (boardStore.available()) {
              reply({ ok: true, value: await boardStore.proxyFetch({ url: req.url, method: req.method, headers: req.headers, body: req.body, projectId: boardId }) })
            } else {
              const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body })
              reply({ ok: true, value: { ok: res.ok, status: res.status, statusText: res.statusText, headers: {}, text: await res.text() } })
            }
          } catch (e) {
            reply({ ok: false, error: e instanceof Error ? e.message : String(e) })
          }
        })()
      }
    }
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [boardId, onOpenSection, fork])

  useEffect(() => {
    const dlg = dialogRef.current
    if (!dlg) return
    if (large && !dlg.open) dlg.showModal()
    else if (!large && dlg.open) dlg.close()
  }, [large])

  // Inline code is served through board-asset:// (a srcdoc frame would inherit the app's CSP and its scripts wouldn't
  // run); the frame waits for that URL.
  const [inlineUrl, setInlineUrl] = useState<string>()
  useEffect(() => {
    if (asset) return
    let alive = true
    void boardStore.putInlineWidget(WIDGET_HOST_PREAMBLE + (code || '')).then(
      (name) => alive && setInlineUrl(`board-asset://${encodeURIComponent(boardId)}/widgets/${name}`),
      () => {},
    )
    return () => {
      alive = false
    }
  }, [asset, code, boardId])
  const srcUrl = asset ? resolveAssetUrl(boardId, asset) : inlineUrl
  const embedded = useWidgetLayout(frameRef, reloadKey)
  const label = title || asset || 'Live widget'

  return (
    <div className="live-widget-box" data-widget-box="true">
      <div className="live-widget-head">
        <span className="live-widget-title">
          <Code2 size={12} />
          <span>{label}</span>
        </span>
        <div className="live-widget-actions">
          <button type="button" className="iconbtn" title="Reload widget" aria-label={`Reload ${label}`} onClick={() => setReloadKey((k) => k + 1)}>
            <RefreshCw size={12} />
          </button>
          {!asset && code && (
            <button type="button" className={`iconbtn${showCode ? ' active' : ''}`} title={showCode ? 'Hide source' : 'Show source'} aria-label={`Source of ${label}`} onClick={() => setShowCode((v) => !v)}>
              <Code2 size={12} />
            </button>
          )}
          {!embedded && <button type="button" className="iconbtn" title="Enlarge widget" aria-label={`Enlarge ${label}`} onClick={() => setLarge(true)}>
            <Maximize2 size={12} />
          </button>}
        </div>
      </div>
      {showCode && code && (
        <pre className="live-widget-code">
          <code>{code}</code>
        </pre>
      )}
      <iframe key={reloadKey} ref={frameRef} className="live-widget-frame" title={label} sandbox="allow-scripts allow-forms" src={srcUrl} style={{ height }} />
      <dialog ref={dialogRef} className="modal embed-dialog" aria-label={label} onClose={() => setLarge(false)}>
        {large && (
          <>
            <div className="modalhead">
              <span>{label}</span>
              <button type="button" className="iconbtn" aria-label="Close" onClick={() => setLarge(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="embed-large">
              <iframe ref={largeFrameRef} title={label} sandbox="allow-scripts allow-forms" src={srcUrl} style={{ height: Math.max(height, 540) }} />
            </div>
          </>
        )}
      </dialog>
    </div>
  )
}

function CanvasVideo({
  boardId,
  src,
  title,
}: {
  boardId: string
  src: string
  title?: string
}) {
  const parsed = parseVideoUrl(src)
  const resolved = parsed?.kind === 'embed' ? parsed.src : resolveAssetUrl(boardId, parsed?.src || src)
  const label = title || parsed?.title || 'Video'

  return (
    <div className="canvas-video-box">
      {parsed?.kind === 'embed' ? (
        <div className="canvas-video-embed">
          <iframe
            src={resolved}
            title={label}
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
            allowFullScreen
          />
        </div>
      ) : (
        <video className="canvas-video-player" controls playsInline preload="metadata" src={resolved} />
      )}
      <div className="board-embed-cap">
        <span className="canvas-video-label">
          <Play size={11} /> {label}
        </span>
      </div>
    </div>
  )
}

function BoardImage({
  boardId,
  src,
  alt,
}: {
  boardId: string
  src: string
  alt?: string
}) {
  const resolved = resolveAssetUrl(boardId, src)
  const [large, setLarge] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const dlg = dialog.current
    if (!dlg) return
    if (large && !dlg.open) dlg.showModal()
    else if (!large && dlg.open) dlg.close()
  }, [large])

  const label = alt || src.split('/').pop() || 'Image'
  return (
    <>
      <span className="board-embed image">
        <img src={resolved} alt={label} />
        <span className="board-embed-cap">
          <span>{label}</span>
          <button
            type="button"
            className="iconbtn"
            aria-label={`Enlarge ${label}`}
            onClick={(e) => {
              e.stopPropagation()
              setLarge(true)
            }}
          >
            <Maximize2 size={12} />
          </button>
        </span>
      </span>
      <dialog ref={dialog} className="modal embed-dialog" aria-label={label} onClose={() => setLarge(false)}>
        {large && (
          <>
            <div className="modalhead">
              <span>{label}</span>
              <button type="button" className="iconbtn" aria-label="Close" onClick={() => setLarge(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="embed-large">
              <img src={resolved} alt={label} />
            </div>
          </>
        )}
      </dialog>
    </>
  )
}

function SectionRef({ id, label, env, className = '' }: { id: string; label: React.ReactNode; env: RenderEnv; className?: string }) {
  const ok = env.exists(id)
  return (
    <a
      href="#"
      className={`clink clink-element ${className}${ok ? '' : ' is-missing'}`}
      data-section-link={id}
      title={ok ? `Open ${env.titleOf(id)}` : 'This section no longer exists'}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        if (ok) env.onOpenSection?.(id)
      }}
    >
      {label}
    </a>
  )
}

function TimelineBlock({ text, env }: { text: string; env: RenderEnv }) {
  const items = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [age = '', label = '', ref = ''] = line.split('|').map((p) => p.trim())
      return { age, label, target: ref ? sectionIdFromHref(ref) : undefined }
    })
    .filter((item) => item.age || item.label)
  if (!items.length) return null
  return (
    <div className="viz-block viz-timeline" role="region" aria-label="Timeline chart">
      <div className="viz-timeline-track">
        {items.map((item, idx) => {
          const linked = Boolean(item.target && env.exists(item.target))
          return (
            <button
              key={idx}
              type="button"
              className={`viz-step${linked ? ' clickable' : ''}${item.label.includes('◇') ? ' board-stop' : ''}`}
              disabled={!linked}
              title={linked ? `Open ${env.titleOf(item.target!)}` : item.label}
              onClick={(e) => {
                e.stopPropagation()
                if (linked) env.onOpenSection?.(item.target!)
              }}
            >
              <span className="viz-step-age">{item.age}</span>
              <span className="viz-step-dot" aria-hidden="true" />
              <span className="viz-step-label">{item.label}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function BarChartBlock({ text }: { text: string }) {
  const rows = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [label = '', rawVal = '0'] = line.split('|').map((p) => p.trim())
      const value = Number.parseFloat(rawVal)
      return { label, value: Number.isFinite(value) ? value : 0, display: rawVal }
    })
    .filter((r) => r.label)

  if (!rows.length) return null
  const max = Math.max(...rows.map((r) => r.value), 1)
  return (
    <div className="viz-block viz-bars" role="region" aria-label="Bar chart">
      {rows.map((row, idx) => (
        <div key={idx} className="viz-bar-row">
          <div className="viz-bar-meta">
            <span className="viz-bar-label">{row.label}</span>
            <span className="viz-bar-val">{row.display}</span>
          </div>
          <div className="viz-bar-track">
            <div
              className="viz-bar-fill"
              style={{
                width: `${Math.max(4, Math.round((row.value / max) * 100))}%`,
                background: CHART_COLORS[idx % CHART_COLORS.length],
              }}
            />
          </div>
        </div>
      ))}
    </div>
  )
}

function FlowBlock({ text, env }: { text: string; env: RenderEnv }) {
  const rows = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const lastArrow = line.lastIndexOf('->')
      const lastColon = line.lastIndexOf(':')
      const hasEdgeLabel = lastArrow !== -1 && lastColon > lastArrow && line.indexOf(')', lastColon) === -1
      const expr = (hasEdgeLabel ? line.slice(0, lastColon) : line).trim()
      const edgeLabel = hasEdgeLabel ? line.slice(lastColon + 1).trim() : ''
      return { parts: expr.split(/\s*->\s*/).filter(Boolean), edgeLabel }
    })
    .filter((r) => r.parts.length >= 2)
  if (!rows.length) return null
  return (
    <div className="viz-block viz-flow" role="region" aria-label="Flow diagram">
      {rows.map((row, idx) => (
        <div key={idx} className="viz-flow-row">
          {row.parts.map((part, pIdx) => (
            <React.Fragment key={pIdx}>
              {pIdx > 0 && (
                <span className="viz-flow-edge">
                  <ArrowRight size={12} />
                  {row.edgeLabel && pIdx === row.parts.length - 1 && <small>{row.edgeLabel}</small>}
                </span>
              )}
              <span className="viz-flow-node">
                {Lexer.lexInline(part).map((t, ti) => {
                  if (t.type === 'link') {
                    const l = t as { href: string; text: string }
                    const id = sectionIdFromHref(l.href)
                    return id ? <SectionRef key={ti} id={id} label={l.text} env={env} /> : <React.Fragment key={ti}>{l.text}</React.Fragment>
                  }
                  return <React.Fragment key={ti}>{'text' in t ? String(t.text) : ''}</React.Fragment>
                })}
              </span>
            </React.Fragment>
          ))}
        </div>
      ))}
    </div>
  )
}

function renderDomNode(node: ChildNode, key: React.Key, env: RenderEnv): React.ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return linkifyFilePaths(node.textContent || '', env, key)
  if (node.nodeType !== Node.ELEMENT_NODE) return null
  const el = node as HTMLElement
  const tag = el.tagName.toLowerCase()
  if (tag === 'script' || tag === 'style') return null

  if (tag === 'div' && el.dataset.type === 'live-widget') {
    return (
      <LiveHtmlWidget
        key={key}
        boardId={env.boardId}
        title={el.dataset.title || el.dataset.asset || 'Live widget'}
        asset={el.dataset.asset || undefined}
        code={el.dataset.code || undefined}
        initialHeight={Number(el.dataset.height) || 220}
        onOpenSection={env.onOpenSection}
      />
    )
  }
  if (tag === 'div' && el.dataset.type === 'canvas-video') {
    return <CanvasVideo key={key} boardId={env.boardId} src={el.dataset.src || ''} title={el.dataset.title} />
  }
  if (tag === 'div' && el.dataset.type === 'canvas-viz') {
    const kind = (el.dataset.kind || '').toLowerCase()
    const raw = el.dataset.raw || ''
    if (kind === 'timeline') return <TimelineBlock key={key} text={raw} env={env} />
    if (kind === 'bar' || kind === 'chart') return <BarChartBlock key={key} text={raw} />
    if (kind === 'flow') return <FlowBlock key={key} text={raw} env={env} />
    return null
  }
  if (tag === 'img') {
    const src = el.getAttribute('src') || el.dataset.asset || ''
    return src ? <BoardImage key={key} boardId={env.boardId} src={src} alt={el.getAttribute('alt') || undefined} /> : null
  }
  if (tag === 'video') {
    const src = el.getAttribute('src') || el.querySelector('source')?.getAttribute('src') || ''
    return src ? <CanvasVideo key={key} boardId={env.boardId} src={src} title={el.getAttribute('title') || undefined} /> : null
  }
  const childEnv = tag === 'pre' ? { ...env, inCodeBlock: true } : env
  const children = () => [...el.childNodes].map((child, idx) => renderDomNode(child, idx, childEnv))
  if (tag === 'a') {
    const id = el.dataset.sectionLink || sectionIdFromHref(el.getAttribute('href') || '')
    if (id) return <SectionRef key={key} id={id} label={children()} env={env} />
    const href = el.getAttribute('href') || ''
    const cardId = el.dataset.cardLink || cardIdFromLink(href)
    if (cardId) {
      return (
        <button
          key={key}
          type="button"
          className="clink clink-card"
          title="Open this card on the board"
          disabled={!env.onOpenCard}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            env.onOpenCard?.(cardId)
          }}
        >
          <LayoutPanelTop size={11} />
          {children()}
        </button>
      )
    }
    if (/^(?:file:\/\/|\/)/.test(href)) {
      const cleanPath = href.replace(/^file:\/\//, '').replace(/:\d+(?:-\d+)?$/, '')
      return (
        <button
          key={key}
          type="button"
          className="clink clink-file"
          title={`Open ${cleanPath}`}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            void openFilePath(cleanPath)
          }}
        >
          {children()}
        </button>
      )
    }
    if (!/^https?:\/\//i.test(href)) return <span key={key}>{children()}</span>
    return (
      <a
        key={key}
        href={href}
        className="clink clink-web"
        title={href}
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          env.onOpenExternal?.(href)
        }}
      >
        {children()}
        <ExternalLink size={10} />
      </a>
    )
  }
  // Reply blocks that can be picked and dragged out carry their block id.
  const block = el.dataset.block
  if (tag === 'table') {
    return (
      <div className="rich-table-wrap" key={key} data-block={block}>
        <table>{children()}</table>
      </div>
    )
  }
  if (!ALLOWED_HTML_TAGS.has(tag)) return <React.Fragment key={key}>{children()}</React.Fragment>
  const props: Record<string, unknown> = { key }
  const className = el.getAttribute('class')
  if (className) props.className = className
  if (block) props['data-block'] = block
  if (tag === 'th' || tag === 'td') {
    const colspan = Number(el.getAttribute('colspan'))
    const rowspan = Number(el.getAttribute('rowspan'))
    if (colspan > 1) props.colSpan = colspan
    if (rowspan > 1) props.rowSpan = rowspan
  }
  if (tag === 'ol') {
    const start = Number(el.getAttribute('start'))
    if (Number.isFinite(start) && start > 1) props.start = start
  }
  if (tag === 'details' && el.hasAttribute('open')) props.open = true
  if (tag === 'br' || tag === 'hr') return React.createElement(tag, props)
  return React.createElement(tag, props, children())
}

const NO_EXISTS = () => false
const NO_TITLE = () => undefined
const DEFAULT_OPEN_EXTERNAL = (url: string) => void openExternalUrl(url)

export function RichBody({
  boardId,
  codebasePath,
  html,
  exists = NO_EXISTS,
  titleOf = NO_TITLE,
  onOpenSection,
  onOpenExternal = DEFAULT_OPEN_EXTERNAL,
  onOpenCard,
  className = '',
}: {
  boardId: string
  codebasePath?: string
  html: string
  exists?: (id: string) => boolean
  titleOf?: (id: string) => string | undefined
  onOpenSection?: (id: string) => void
  onOpenExternal?: (url: string) => void
  onOpenCard?: (id: string) => void
  className?: string
}) {
  const parsed = useMemo(() => {
    const clean = ensureHtmlBody(html)
    if (!clean.trim()) return null
    return new DOMParser().parseFromString(clean, 'text/html').body
  }, [html])
  const env: RenderEnv = { boardId, codebasePath, exists, titleOf, onOpenSection, onOpenExternal, onOpenCard }
  if (!parsed) return null
  return <div className={`rich-body ${className}`}>{[...parsed.childNodes].map((node, idx) => renderDomNode(node, idx, env))}</div>
}
