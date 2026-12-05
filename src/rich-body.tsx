// Renders an element's HTML body (with automatic Markdown fallback), tables, inline links,
// Q&A highlights, native charts (timeline, bar, flow), images, videos, and live sandboxed HTML/API widgets.
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Lexer } from 'marked'
import {
  ArrowRight,
  Code2,
  ExternalLink,
  Maximize2,
  MessageCircleQuestion,
  Play,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react'
import { buildCanvasHref, findInlineLinks, parseCanvasHref } from './canvas-model'
import type { CanvasElement, ParsedCanvasLink, QuestionThread } from './canvas-model'
import { ensureHtmlBody, parseVideoUrl } from './html-codec'
import { boardStore } from './board-bridge'

export type LinkActivation = {
  elementId: string
  anchorIndex?: number
  label: string
  parsed: ParsedCanvasLink
  rect: DOMRect
}

type RenderEnv = {
  boardId: string
  elementId: string
  elementsById: Map<string, CanvasElement>
  questions: Record<string, QuestionThread>
  anchors: ReturnType<typeof findInlineLinks>
  nextAnchorIndex: (href: string, label: string) => number | undefined
  onActivateLink?: (act: LinkActivation) => void
  onOpenExternal?: (url: string) => void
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

const WIDGET_HOST_PREAMBLE = `<!doctype html><meta charset="utf-8"><style>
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
  window.codeboard = {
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
  if (/^(?:https?:|data:|blob:|board-asset:|plan-asset:)/i.test(clean)) return clean
  return `board-asset://${encodeURIComponent(boardId)}/${encodeURIComponent(clean)}`
}

export function LiveHtmlWidget({
  boardId,
  elementId,
  title,
  asset,
  code,
  initialHeight = 220,
  editable,
  onChangeCode,
  onPeekElement,
}: {
  boardId: string
  elementId: string
  title: string
  asset?: string
  code?: string
  initialHeight?: number
  editable?: boolean
  onChangeCode?: (nextCode: string, nextTitle?: string) => void
  onActivateLink?: (act: LinkActivation) => void
  onPeekElement?: (targetId: string, label: string, rect: DOMRect) => void
}) {
  const [height, setHeight] = useState(Math.max(100, Math.min(820, initialHeight || 220)))
  const [large, setLarge] = useState(false)
  const [showCode, setShowCode] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [draftCode, setDraftCode] = useState(code || '')
  const frameRef = useRef<HTMLIFrameElement>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    setDraftCode(code || '')
  }, [code])

  useEffect(() => {
    function onMsg(event: MessageEvent) {
      const win = frameRef.current?.contentWindow
      if (!win || event.source !== win || !event.data?.codeboard) return
      if (typeof event.data.height === 'number' && event.data.height > 0) {
        setHeight(Math.min(Math.max(event.data.height, 90), 820))
      }
      if (typeof event.data.peek === 'string' && event.data.peek.trim() && onPeekElement) {
        const rect = frameRef.current?.getBoundingClientRect() ?? new DOMRect(120, 120, 200, 120)
        onPeekElement(event.data.peek.trim(), String(event.data.label || event.data.peek), rect)
      }
      if (event.data.proxyFetch && typeof event.data.proxyFetch.id === 'number') {
        const req = event.data.proxyFetch
        const run = async () => {
          try {
            if (boardStore.available()) {
              const value = await boardStore.proxyFetch({
                url: req.url,
                method: req.method,
                headers: req.headers,
                body: req.body,
              })
              win.postMessage({ codeboardReply: true, id: req.id, ok: true, value }, '*')
            } else {
              const res = await fetch(req.url, {
                method: req.method,
                headers: req.headers,
                body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
              })
              const text = await res.text()
              win.postMessage(
                {
                  codeboardReply: true,
                  id: req.id,
                  ok: true,
                  value: { ok: res.ok, status: res.status, statusText: res.statusText, headers: {}, text },
                },
                '*',
              )
            }
          } catch (e) {
            win.postMessage(
              {
                codeboardReply: true,
                id: req.id,
                ok: false,
                error: e instanceof Error ? e.message : String(e),
              },
              '*',
            )
          }
        }
        void run()
      }
    }
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [onPeekElement, elementId])

  useEffect(() => {
    if (large) dialogRef.current?.showModal()
    else dialogRef.current?.close()
  }, [large])

  const srcUrl = asset ? resolveAssetUrl(boardId, asset) : undefined
  const srcDoc = !srcUrl ? WIDGET_HOST_PREAMBLE + (code || '') : undefined
  const label = title || asset || 'Live HTML Widget'

  return (
    <div className="live-widget-box" contentEditable={false} data-widget-box="true">
      <div className="live-widget-head">
        <span className="live-widget-title">
          <Code2 size={12} />
          <span>{label}</span>
        </span>
        <div className="live-widget-actions">
          <button
            type="button"
            className="iconbtn"
            title="Reload widget"
            aria-label={`Reload ${label}`}
            onClick={(e) => {
              e.stopPropagation()
              setReloadKey((k) => k + 1)
            }}
          >
            <RefreshCw size={12} />
          </button>
          {!asset && onChangeCode && (
            <button
              type="button"
              className={`iconbtn${showCode ? ' active' : ''}`}
              title={showCode ? 'Hide widget HTML' : 'Edit widget HTML/JS'}
              aria-label={`Edit HTML for ${label}`}
              onClick={(e) => {
                e.stopPropagation()
                setShowCode((v) => !v)
              }}
            >
              <Code2 size={12} />
            </button>
          )}
          <button
            type="button"
            className="iconbtn"
            title="Enlarge widget"
            aria-label={`Enlarge ${label}`}
            onClick={(e) => {
              e.stopPropagation()
              setLarge(true)
            }}
          >
            <Maximize2 size={12} />
          </button>
        </div>
      </div>

      {showCode && onChangeCode && (
        <div className="live-widget-code">
          <textarea
            className="ccard-textarea widget-code-ta"
            aria-label={`HTML source of ${label}`}
            rows={8}
            value={draftCode}
            onChange={(e) => {
              setDraftCode(e.target.value)
              onChangeCode(e.target.value, title)
            }}
          />
        </div>
      )}

      <iframe
        key={reloadKey}
        ref={frameRef}
        className="live-widget-frame"
        title={label}
        sandbox="allow-scripts allow-forms"
        src={srcUrl}
        srcDoc={srcDoc}
        style={{ height }}
      />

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
              <iframe
                title={label}
                sandbox="allow-scripts allow-forms"
                src={srcUrl}
                srcDoc={srcDoc}
                style={{ height: Math.max(height, 540) }}
              />
            </div>
          </>
        )}
      </dialog>
      {editable && <span className="sr-only">Widget block</span>}
    </div>
  )
}

export function CanvasVideo({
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
    <div className="canvas-video-box" contentEditable={false}>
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

export function BoardImage({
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
    if (large) dialog.current?.showModal()
    else dialog.current?.close()
  }, [large])

  const label = alt || src.split('/').pop() || 'Image'
  return (
    <>
      <span className="board-embed image" contentEditable={false}>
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

export function TimelineBlock({
  text,
  elementId,
  elementsById,
  onActivateLink,
}: {
  text: string
  elementId: string
  elementsById: Map<string, CanvasElement>
  onActivateLink?: (act: LinkActivation) => void
}) {
  const items = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [age = '', label = '', ref = ''] = line.split('|').map((p) => p.trim())
      const parsed = ref ? parseCanvasHref(ref) : undefined
      return { age, label, parsed }
    })
    .filter((item) => item.age || item.label)

  if (!items.length) return null
  return (
    <div className="viz-block viz-timeline" role="region" aria-label="Timeline chart" contentEditable={false}>
      <div className="viz-timeline-track">
        {items.map((item, idx) => {
          const linked = item.parsed?.targetId && elementsById.has(item.parsed.targetId)
          const isBoard = item.label.includes('◇')
          return (
            <button
              key={idx}
              type="button"
              className={`viz-step${linked ? ' clickable' : ''}${isBoard ? ' board-stop' : ''}`}
              disabled={!linked}
              title={linked ? `Peek ${elementsById.get(item.parsed!.targetId!)?.title}` : item.label}
              onClick={(e) => {
                if (!linked || !item.parsed || !onActivateLink) return
                e.stopPropagation()
                onActivateLink({
                  elementId,
                  label: item.label,
                  parsed: item.parsed,
                  rect: e.currentTarget.getBoundingClientRect(),
                })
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

export function BarChartBlock({ text }: { text: string }) {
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
    <div className="viz-block viz-bars" role="region" aria-label="Bar chart" contentEditable={false}>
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

export function FlowBlock({
  text,
  elementId,
  elementsById,
  onActivateLink,
}: {
  text: string
  elementId: string
  elementsById: Map<string, CanvasElement>
  onActivateLink?: (act: LinkActivation) => void
}) {
  const rows = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [expr, edgeLabel = ''] = line.split(':').map((p) => p.trim())
      const parts = expr.split(/\s*->\s*/).filter(Boolean)
      return { parts, edgeLabel }
    })
    .filter((r) => r.parts.length >= 2)

  if (!rows.length) return null
  return (
    <div className="viz-block viz-flow" role="region" aria-label="Flow diagram" contentEditable={false}>
      {rows.map((row, idx) => (
        <div key={idx} className="viz-flow-row">
          {row.parts.map((part, pIdx) => {
            const inline = Lexer.lexInline(part)
            return (
              <React.Fragment key={pIdx}>
                {pIdx > 0 && (
                  <span className="viz-flow-edge">
                    <ArrowRight size={12} />
                    {row.edgeLabel && pIdx === row.parts.length - 1 && <small>{row.edgeLabel}</small>}
                  </span>
                )}
                <span className="viz-flow-node">
                  {inline.map((t, ti) => {
                    if (t.type === 'link') {
                      const l = t as { href: string; text: string; title?: string }
                      const parsed = parseCanvasHref(l.href, l.title)
                      if (parsed && parsed.targetId && elementsById.has(parsed.targetId)) {
                        return (
                          <a
                            key={ti}
                            href="#"
                            className="clink clink-element"
                            onClick={(e) => {
                              e.preventDefault()
                              e.stopPropagation()
                              onActivateLink?.({
                                elementId,
                                label: l.text,
                                parsed,
                                rect: e.currentTarget.getBoundingClientRect(),
                              })
                            }}
                          >
                            {l.text}
                          </a>
                        )
                      }
                      return <React.Fragment key={ti}>{l.text}</React.Fragment>
                    }
                    return <React.Fragment key={ti}>{'text' in t ? String(t.text) : ''}</React.Fragment>
                  })}
                </span>
              </React.Fragment>
            )
          })}
        </div>
      ))}
    </div>
  )
}

function CanvasLink({
  href,
  targetIdAttr,
  relAttr,
  qaAttr,
  title,
  labelText,
  children,
  env,
}: {
  href: string
  targetIdAttr?: string | null
  relAttr?: string | null
  qaAttr?: string | null
  title?: string | null
  labelText: string
  children: React.ReactNode
  env: RenderEnv
}) {
  let parsed = parseCanvasHref(href, relAttr || title)
  const extraQa = (qaAttr || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!parsed && (targetIdAttr || extraQa.length)) {
    parsed = {
      kind: targetIdAttr && extraQa.length ? 'both' : targetIdAttr ? 'element' : 'question',
      targetId: targetIdAttr || undefined,
      relationship: targetIdAttr ? relAttr || undefined : undefined,
      qaIds: extraQa,
    }
  } else if (parsed) {
    const targetId = targetIdAttr || parsed.targetId
    const qaIds = [...new Set([...parsed.qaIds, ...extraQa])]
    const relationship = targetId ? relAttr || parsed.relationship : undefined
    parsed = {
      kind: targetId && qaIds.length ? 'both' : targetId ? 'element' : 'question',
      targetId,
      relationship,
      qaIds,
    }
  }

  if (parsed) {
    const canonicalHref = buildCanvasHref({ targetId: parsed.targetId, qaIds: parsed.qaIds }) || href
    const anchorIndex = env.nextAnchorIndex(canonicalHref, labelText)
    const targetEl = parsed.targetId ? env.elementsById.get(parsed.targetId) : undefined
    const pendingQa = parsed.qaIds.some((id) => env.questions[id]?.status === 'pending')
    const hasMissing = Boolean(parsed.targetId && !targetEl)
    const isArchived = Boolean(targetEl?.archived)
    const kindClass =
      parsed.kind === 'both' ? 'clink-both' : parsed.kind === 'question' ? 'clink-question' : 'clink-element'
    const tooltipParts: string[] = []
    if (targetEl) {
      const prefix = isArchived ? 'Archived · ' : ''
      tooltipParts.push(
        parsed.relationship ? `${prefix}${parsed.relationship} → ${targetEl.title}` : `${prefix}Peek ${targetEl.title}`,
      )
    } else if (parsed.targetId) {
      tooltipParts.push(`Missing element (${parsed.targetId})`)
    }
    if (parsed.qaIds.length) {
      const firstQ = env.questions[parsed.qaIds[0]]?.messages[0]?.text
      tooltipParts.push(firstQ ? `AI Q&A: ${firstQ}` : `${parsed.qaIds.length} AI question(s)`)
    }

    return (
      <a
        href="#"
        className={`clink ${kindClass}${pendingQa ? ' is-pending' : ''}${hasMissing ? ' is-missing' : ''}${isArchived ? ' is-archived' : ''}`}
        data-clink-kind={parsed.kind}
        data-anchor-index={anchorIndex !== undefined ? String(anchorIndex) : undefined}
        data-target-id={parsed.targetId}
        data-rel={parsed.relationship}
        data-qa={parsed.qaIds.length ? parsed.qaIds.join(',') : undefined}
        title={tooltipParts.join(' · ')}
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          env.onActivateLink?.({
            elementId: env.elementId,
            anchorIndex,
            label: labelText,
            parsed: parsed!,
            rect: e.currentTarget.getBoundingClientRect(),
          })
        }}
      >
        {children}
        {parsed.kind === 'question' && (
          <span className="clink-pip qa-pip" aria-hidden="true">
            {pendingQa ? <Sparkles size={10} className="spin" /> : <MessageCircleQuestion size={10} />}
          </span>
        )}
        {parsed.kind === 'both' && (
          <span className="clink-pip both-pip" aria-hidden="true">
            {pendingQa ? <Sparkles size={10} className="spin" /> : '?'}
          </span>
        )}
      </a>
    )
  }

  const isWeb = /^https?:\/\//i.test(href)
  if (!isWeb) return <span className="clink-plain">{children}</span>
  return (
    <a
      href={href}
      className="clink clink-web"
      title={href}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        env.onOpenExternal?.(href)
      }}
    >
      {children}
      <ExternalLink size={10} />
    </a>
  )
}

function renderDomNode(node: ChildNode, key: React.Key, env: RenderEnv): React.ReactNode {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return null

  const el = node as HTMLElement
  const tag = el.tagName.toLowerCase()

  if (tag === 'script' || tag === 'style') return null

  // Custom block: Live HTML / API widget
  if (tag === 'div' && el.dataset.type === 'live-widget') {
    return (
      <LiveHtmlWidget
        key={key}
        boardId={env.boardId}
        elementId={env.elementId}
        title={el.dataset.title || el.dataset.asset || 'Live HTML Widget'}
        asset={el.dataset.asset || undefined}
        code={el.dataset.code || undefined}
        initialHeight={Number(el.dataset.height) || 220}
        onPeekElement={(targetId, label, rect) => {
          env.onActivateLink?.({
            elementId: env.elementId,
            label,
            parsed: { kind: 'element', targetId, qaIds: [] },
            rect,
          })
        }}
      />
    )
  }

  // Custom block: Video
  if (tag === 'div' && el.dataset.type === 'canvas-video') {
    return <CanvasVideo key={key} boardId={env.boardId} src={el.dataset.src || ''} title={el.dataset.title} />
  }

  // Custom block: Native visual chart (timeline, bar, flow)
  if (tag === 'div' && el.dataset.type === 'canvas-viz') {
    const kind = (el.dataset.kind || '').toLowerCase()
    const raw = el.dataset.raw || ''
    if (kind === 'timeline') {
      return (
        <TimelineBlock
          key={key}
          text={raw}
          elementId={env.elementId}
          elementsById={env.elementsById}
          onActivateLink={env.onActivateLink}
        />
      )
    }
    if (kind === 'bar' || kind === 'chart') {
      return <BarChartBlock key={key} text={raw} />
    }
    if (kind === 'flow') {
      return (
        <FlowBlock
          key={key}
          text={raw}
          elementId={env.elementId}
          elementsById={env.elementsById}
          onActivateLink={env.onActivateLink}
        />
      )
    }
    return null
  }

  // Images
  if (tag === 'img') {
    const src = el.getAttribute('src') || el.dataset.asset || ''
    if (!src) return null
    return <BoardImage key={key} boardId={env.boardId} src={src} alt={el.getAttribute('alt') || undefined} />
  }

  // Video tag directly in HTML
  if (tag === 'video') {
    const src = el.getAttribute('src') || el.querySelector('source')?.getAttribute('src') || ''
    if (!src) return null
    return <CanvasVideo key={key} boardId={env.boardId} src={src} title={el.getAttribute('title') || undefined} />
  }

  // Links (canvas links + Q&A + web)
  if (tag === 'a') {
    const children = [...el.childNodes].map((child, idx) => renderDomNode(child, idx, env))
    return (
      <CanvasLink
        key={key}
        href={el.getAttribute('href') || ''}
        targetIdAttr={el.dataset.targetId}
        relAttr={el.dataset.rel}
        qaAttr={el.dataset.qa}
        title={el.getAttribute('title')}
        labelText={el.textContent || ''}
        env={env}
      >
        {children}
      </CanvasLink>
    )
  }

  // Tables wrapped in horizontal scroll container
  if (tag === 'table') {
    const children = [...el.childNodes].map((child, idx) => renderDomNode(child, idx, env))
    return (
      <div className="rich-table-wrap" key={key}>
        <table>{children}</table>
      </div>
    )
  }

  const children = [...el.childNodes].map((child, idx) => renderDomNode(child, idx, env))

  if (!ALLOWED_HTML_TAGS.has(tag)) {
    return <React.Fragment key={key}>{children}</React.Fragment>
  }

  const props: Record<string, unknown> = { key }
  const className = el.getAttribute('class')
  if (className) props.className = className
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
  if (tag === 'details' && el.hasAttribute('open')) {
    props.open = true
  }

  if (tag === 'br' || tag === 'hr') {
    return React.createElement(tag, props)
  }
  return React.createElement(tag, props, children)
}

export function RichBody({
  boardId,
  elementId,
  body,
  elementsById,
  questions,
  onActivateLink,
  onOpenExternal,
}: {
  boardId: string
  elementId: string
  body: string
  elementsById: Map<string, CanvasElement>
  questions: Record<string, QuestionThread>
  onActivateLink?: (act: LinkActivation) => void
  onOpenExternal?: (url: string) => void
}) {
  const html = useMemo(() => ensureHtmlBody(body), [body])
  const anchors = useMemo(() => findInlineLinks(html), [html])
  const parsedBody = useMemo(() => {
    if (!html.trim()) return null
    const doc = new DOMParser().parseFromString(html, 'text/html')
    return doc.body
  }, [html])

  let cursor = 0
  const env: RenderEnv = {
    boardId,
    elementId,
    elementsById,
    questions,
    anchors,
    nextAnchorIndex: (href, label) => {
      for (let i = cursor; i < anchors.length; i++) {
        if (anchors[i].href === href) {
          cursor = i + 1
          return anchors[i].index
        }
      }
      const fallback = anchors.find((a) => a.href === href && a.label === label)
      return fallback?.index
    },
    onActivateLink,
    onOpenExternal,
  }

  if (!parsedBody) return <div className="rich-body" />
  return (
    <div className="rich-body">
      {[...parsedBody.childNodes].map((node, idx) => renderDomNode(node, idx, env))}
    </div>
  )
}
