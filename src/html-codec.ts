// Pure HTML <-> Markdown codec and sanitization helpers for directly-editable canvas elements.
// Works in both browser and Node (unit tests) without requiring a DOM.
import { Lexer } from 'marked'
import type { Token, Tokens } from 'marked'

const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|ogv)$/i
const HTML_EXT_RE = /\.html?$/i

export function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

export function decodeHtmlEntities(text: string): string {
  return String(text ?? '')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, name) => {
      switch (name) {
        case 'amp':
          return '&'
        case 'lt':
          return '<'
        case 'gt':
          return '>'
        case 'quot':
          return '"'
        case '#39':
        case 'apos':
          return "'"
        case 'nbsp':
          return ' '
        default:
          return `&${name};`
      }
    })
}

export function isHtmlBody(body: string): boolean {
  const trimmed = (body || '').trim()
  if (!trimmed) return false
  return /^<(?:p|h[1-6]|ul|ol|li|table|thead|tbody|blockquote|pre|hr|div|figure|img|video|iframe|section|article|a)\b/i.test(
    trimmed,
  )
}

export function htmlToPlainText(html: string): string {
  if (!html) return ''
  if (!isHtmlBody(html)) {
    return html
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/\[([^\]]+)\]\((?:el|qa|https?):[^)]+\)/g, '$1')
      .replace(/[*_`~#>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  }
  return decodeHtmlEntities(
    html
      .replace(/<div[^>]*data-type="live-widget"[^>]*>[\s\S]*?<\/div>/gi, ' [Live Widget] ')
      .replace(/<div[^>]*data-type="canvas-video"[^>]*>[\s\S]*?<\/div>/gi, ' [Video] ')
      .replace(/<div[^>]*data-type="canvas-viz"[^>]*>[\s\S]*?<\/div>/gi, ' [Chart] ')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, ' ')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim()
}

export function sanitizeCanvasHtml(html: string): string {
  if (!html) return ''
  // Preserve serialized code inside data-code="..." attributes while stripping live <script>/<style> tags in the card DOM.
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/href\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, 'href="#"')
}

function parseCanvasHrefRaw(href: string, title?: string | null): {
  targetId?: string
  relationship?: string
  qaIds: string[]
} | null {
  const clean = (href || '').trim()
  if (clean.startsWith('el:')) {
    const rest = clean.slice(3)
    const qIdx = rest.indexOf('?')
    const rawTarget = qIdx >= 0 ? rest.slice(0, qIdx) : rest
    const query = qIdx >= 0 ? rest.slice(qIdx + 1) : ''
    let targetId = rawTarget
    try {
      targetId = decodeURIComponent(rawTarget)
    } catch {
      /* keep raw */
    }
    if (!targetId) return null
    const params = new URLSearchParams(query)
    const qaIds = (params.get('qa') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const rel = (title?.trim() || params.get('rel')?.trim() || '') || undefined
    return { targetId, relationship: rel, qaIds }
  }
  if (clean.startsWith('qa:')) {
    const qaIds = clean
      .slice(3)
      .split(',')
      .map((s) => {
        try {
          return decodeURIComponent(s.trim())
        } catch {
          return s.trim()
        }
      })
      .filter(Boolean)
    if (!qaIds.length) return null
    return { qaIds }
  }
  return null
}

export function formatHtmlCanvasLink(
  innerHtml: string,
  opts: { targetId?: string; relationship?: string; qaIds?: string[] },
): string {
  const qaIds = [...new Set((opts.qaIds ?? []).filter(Boolean))]
  const targetId = opts.targetId?.trim() || undefined
  const rel = opts.relationship?.trim() || undefined
  if (!targetId && !qaIds.length) return innerHtml

  const href = targetId
    ? qaIds.length
      ? `el:${encodeURIComponent(targetId)}?qa=${qaIds.map(encodeURIComponent).join(',')}`
      : `el:${encodeURIComponent(targetId)}`
    : `qa:${qaIds.map(encodeURIComponent).join(',')}`

  const attrs = ['data-canvas-link="true"', `href="${escapeAttr(href)}"`]
  if (targetId) attrs.push(`data-target-id="${escapeAttr(targetId)}"`)
  if (rel && targetId) attrs.push(`data-rel="${escapeAttr(rel)}"`)
  if (qaIds.length) attrs.push(`data-qa="${escapeAttr(qaIds.join(','))}"`)
  return `<a ${attrs.join(' ')}>${innerHtml}</a>`
}

function renderInlineTokensToHtml(tokens: Token[] | undefined): string {
  return (tokens ?? [])
    .map((t) => {
      switch (t.type) {
        case 'strong':
          return `<strong>${renderInlineTokensToHtml((t as Tokens.Strong).tokens)}</strong>`
        case 'em':
          return `<em>${renderInlineTokensToHtml((t as Tokens.Em).tokens)}</em>`
        case 'del':
          return `<s>${renderInlineTokensToHtml((t as Tokens.Del).tokens)}</s>`
        case 'codespan':
          return `<code>${escapeHtml(decodeHtmlEntities((t as Tokens.Codespan).text))}</code>`
        case 'br':
          return '<br />'
        case 'link': {
          const link = t as Tokens.Link
          const inner = renderInlineTokensToHtml(link.tokens) || escapeHtml(decodeHtmlEntities(link.text))
          const canvas = parseCanvasHrefRaw(link.href, link.title)
          if (canvas) {
            return formatHtmlCanvasLink(inner, canvas)
          }
          if (/^https?:\/\//i.test(link.href)) {
            return `<a href="${escapeAttr(link.href)}" data-web-link="true">${inner}</a>`
          }
          return inner
        }
        case 'image': {
          const img = t as Tokens.Image
          const src = img.href.trim()
          const alt = decodeHtmlEntities(img.text || '')
          if (HTML_EXT_RE.test(src)) {
            return `<div data-type="live-widget" data-asset="${escapeAttr(src)}" data-title="${escapeAttr(alt || src)}" data-height="240"></div>`
          }
          if (VIDEO_EXT_RE.test(src)) {
            return `<div data-type="canvas-video" data-src="${escapeAttr(src)}" data-title="${escapeAttr(alt || src)}"></div>`
          }
          return `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}" />`
        }
        case 'text':
          return 'tokens' in t && t.tokens
            ? renderInlineTokensToHtml(t.tokens)
            : escapeHtml(decodeHtmlEntities((t as Tokens.Text).text))
        case 'escape':
          return escapeHtml((t as Tokens.Escape).text)
        default:
          return 'text' in t ? escapeHtml(decodeHtmlEntities(String(t.text))) : ''
      }
    })
    .join('')
}

function renderBlockTokensToHtml(tokens: Token[]): string {
  return tokens
    .map((t) => {
      switch (t.type) {
        case 'space':
        case 'def':
          return ''
        case 'heading': {
          const h = t as Tokens.Heading
          const tag = h.depth <= 2 ? 'h3' : 'h4'
          return `<${tag}>${renderInlineTokensToHtml(h.tokens)}</${tag}>`
        }
        case 'paragraph': {
          const p = t as Tokens.Paragraph
          // If a paragraph consists solely of a single block media/widget image token, unwrap the <p>.
          if (p.tokens?.length === 1 && p.tokens[0].type === 'image') {
            const img = p.tokens[0] as Tokens.Image
            if (HTML_EXT_RE.test(img.href) || VIDEO_EXT_RE.test(img.href)) {
              return renderInlineTokensToHtml(p.tokens)
            }
          }
          return `<p>${renderInlineTokensToHtml(p.tokens)}</p>`
        }
        case 'code': {
          const code = t as Tokens.Code
          const lang = (code.lang || '').trim().toLowerCase()
          if (lang === 'timeline' || lang === 'bar' || lang === 'chart' || lang === 'flow') {
            const kind = lang === 'chart' ? 'bar' : lang
            return `<div data-type="canvas-viz" data-kind="${escapeAttr(kind)}" data-raw="${escapeAttr(code.text)}"></div>`
          }
          if (lang === 'html-widget' || lang === 'widget') {
            return `<div data-type="live-widget" data-title="Interactive Widget" data-height="240" data-code="${escapeAttr(code.text)}"></div>`
          }
          return `<pre><code>${escapeHtml(code.text)}</code></pre>`
        }
        case 'blockquote':
          return `<blockquote>${renderBlockTokensToHtml((t as Tokens.Blockquote).tokens)}</blockquote>`
        case 'hr':
          return '<hr />'
        case 'list': {
          const list = t as Tokens.List
          const tag = list.ordered ? 'ol' : 'ul'
          const startAttr = list.ordered && list.start && list.start !== 1 ? ` start="${list.start}"` : ''
          const items = list.items
            .map((item) => {
              const inner = renderBlockTokensToHtml(item.tokens)
              const wrapped = /^<(?:p|ul|ol|blockquote|pre|div|table)\b/i.test(inner.trim())
                ? inner
                : `<p>${inner}</p>`
              return `<li>${wrapped}</li>`
            })
            .join('')
          return `<${tag}${startAttr}>${items}</${tag}>`
        }
        case 'checkbox':
          return (t as Tokens.Checkbox).checked ? '☑ ' : '☐ '
        case 'table': {
          const table = t as Tokens.Table
          const headCells = table.header
            .map((cell) => `<th><p>${renderInlineTokensToHtml(cell.tokens)}</p></th>`)
            .join('')
          const bodyRows = table.rows
            .map(
              (row) =>
                `<tr>${row.map((cell) => `<td><p>${renderInlineTokensToHtml(cell.tokens)}</p></td>`).join('')}</tr>`,
            )
            .join('')
          return `<table><thead><tr>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table>`
        }
        case 'text':
          return renderInlineTokensToHtml([t])
        case 'html': {
          const raw = (t as Tokens.HTML).text || ''
          return sanitizeCanvasHtml(raw)
        }
        default:
          return t.raw?.trim() ? `<p>${escapeHtml(t.raw.trim())}</p>` : ''
      }
    })
    .filter(Boolean)
    .join('\n')
}

export function markdownToCanvasHtml(md: string): string {
  const clean = (md || '').trim()
  if (!clean) return ''
  const tokens = Lexer.lex(clean)
  return renderBlockTokensToHtml(tokens)
}

export function ensureHtmlBody(body: string): string {
  const trimmed = (body || '').trim()
  if (!trimmed) return ''
  if (isHtmlBody(trimmed)) return sanitizeCanvasHtml(trimmed)
  return markdownToCanvasHtml(trimmed)
}

/** Converts a user-pasted video URL (YouTube, Vimeo, Loom, or direct video file) into embed metadata. */
export function parseVideoUrl(rawUrl: string): { kind: 'embed' | 'video'; src: string; title: string } | null {
  const trimmed = (rawUrl || '').trim()
  if (!trimmed) return null
  if (VIDEO_EXT_RE.test(trimmed)) {
    return { kind: 'video', src: trimmed, title: trimmed.split('/').pop() || 'Video' }
  }
  try {
    const u = new URL(trimmed)
    const host = u.hostname.replace(/^www\./, '').toLowerCase()
    if (host === 'youtube.com' || host === 'm.youtube.com') {
      const v = u.searchParams.get('v')
      const embedMatch = /^\/(?:embed|shorts)\/([\w-]+)/.exec(u.pathname)
      const id = v || embedMatch?.[1]
      if (id) return { kind: 'embed', src: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}`, title: 'YouTube video' }
    }
    if (host === 'youtu.be') {
      const id = u.pathname.replace(/^\//, '').split('/')[0]
      if (id) return { kind: 'embed', src: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}`, title: 'YouTube video' }
    }
    if (host === 'vimeo.com') {
      const id = /^\/(\d+)/.exec(u.pathname)?.[1]
      if (id) return { kind: 'embed', src: `https://player.vimeo.com/video/${id}`, title: 'Vimeo video' }
    }
    if (host === 'loom.com') {
      const id = /^\/(?:share|embed)\/([\w-]+)/.exec(u.pathname)?.[1]
      if (id) return { kind: 'embed', src: `https://www.loom.com/embed/${encodeURIComponent(id)}`, title: 'Loom video' }
    }
  } catch {
    /* not an absolute URL */
  }
  return null
}
