// HTML helpers for Plan and Context text: Markdown → HTML (agents may answer in Markdown), sanitizing,
// plain text and video URLs. Works in the browser and in Node (unit tests) without a DOM.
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
      .replace(/\[([^\]]+)\]\((?:section|el|https?):[^)]+\)/g, '$1')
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

export function sanitizeHtml(html: string): string {
  if (!html) return ''
  // Preserve serialized code inside data-code="..." attributes while stripping live <script>/<style> tags in the card DOM.
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/href\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, 'href="#"')
}

/** `section:ID` / legacy `el:ID` → section id. */
export function sectionIdFromHref(href: string): string | undefined {
  const m = /^(?:section|el):([^?#\s]+)/.exec((href || '').trim())
  if (!m) return undefined
  try {
    return decodeURIComponent(m[1])
  } catch {
    return m[1]
  }
}

export function sectionLink(id: string, innerHtml: string): string {
  return `<a data-section-link="${escapeAttr(id)}" href="section:${escapeAttr(encodeURIComponent(id))}">${innerHtml}</a>`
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
          const sectionId = sectionIdFromHref(link.href)
          if (sectionId) return sectionLink(sectionId, inner)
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

/** A list as HTML. `itemAttrs` adds attributes to each item (the reply blocks tag them so they can be picked). */
function renderListToHtml(list: Tokens.List, itemAttrs: (i: number) => string = () => ''): string {
  // A checklist becomes the editor's task list, with real checkboxes.
  if (list.items.length && list.items.every((item) => item.task)) {
    const tasks = list.items
      .map((item, i) => {
        const inner = renderBlockTokensToHtml(item.tokens.filter((x) => x.type !== 'checkbox')).trim()
        const wrapped = /^<(?:p|ul|ol|blockquote|pre|div|table)\b/i.test(inner) ? inner : `<p>${inner}</p>`
        return `<li data-type="taskItem" data-checked="${item.checked ? 'true' : 'false'}"${itemAttrs(i)}>${wrapped}</li>`
      })
      .join('')
    return `<ul data-type="taskList">${tasks}</ul>`
  }
  const tag = list.ordered ? 'ol' : 'ul'
  const startAttr = list.ordered && list.start && list.start !== 1 ? ` start="${list.start}"` : ''
  const items = list.items
    .map((item, i) => {
      const inner = renderBlockTokensToHtml(item.tokens)
      const wrapped = /^<(?:p|ul|ol|blockquote|pre|div|table)\b/i.test(inner.trim()) ? inner : `<p>${inner}</p>`
      return `<li${itemAttrs(i)}>${wrapped}</li>`
    })
    .join('')
  return `<${tag}${startAttr}>${items}</${tag}>`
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
          const tag = `h${Math.min(h.depth, 4)}`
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
        case 'list':
          return renderListToHtml(t as Tokens.List)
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
          return sanitizeHtml(raw)
        }
        default:
          return t.raw?.trim() ? `<p>${escapeHtml(t.raw.trim())}</p>` : ''
      }
    })
    .filter(Boolean)
    .join('\n')
}

export function markdownToHtml(md: string): string {
  const clean = (md || '').trim()
  if (!clean) return ''
  const tokens = Lexer.lex(clean)
  return renderBlockTokensToHtml(tokens)
}

/** One pickable block of a reply: the blocks it selects (a heading takes its whole section) and its Markdown. */
export type ReplyBlock = { ids: string[]; md: string }

/**
 * A reply split into blocks that can be picked one at a time: each paragraph, heading, list item, table, code
 * block and quote is tagged with `data-block`. Picking a heading picks everything under it, up to the next
 * heading of the same or a higher level. Each block keeps its Markdown, so a table dragged out stays a table.
 */
export function markdownBlocks(md: string): { html: string; blocks: Record<string, ReplyBlock> } {
  const clean = (md || '').trim()
  const blocks: Record<string, ReplyBlock> = {}
  if (!clean) return { html: '', blocks }
  const tokens = Lexer.lex(clean)
  const parts: string[] = []
  // The ids each top-level token contributes (a list contributes one per item).
  const idsOf: string[][] = tokens.map(() => [])
  tokens.forEach((t, i) => {
    if (t.type === 'list') {
      const list = t as Tokens.List
      parts.push(renderListToHtml(list, (k) => ` data-block="${i}.${k}"`))
      list.items.forEach((item, k) => {
        const id = `${i}.${k}`
        idsOf[i].push(id)
        blocks[id] = { ids: [id], md: item.raw.trim() }
      })
      return
    }
    const html = renderBlockTokensToHtml([t])
    if (!html) return
    // Only plain blocks are tagged; charts, widgets and videos keep their own controls.
    const tagged = /^<(p|h[1-6]|pre|blockquote|table)\b/i.test(html)
    if (!tagged) {
      parts.push(html)
      return
    }
    parts.push(html.replace(/^<([a-z0-9]+)/i, `<$1 data-block="${i}"`))
    idsOf[i].push(String(i))
    blocks[String(i)] = { ids: [String(i)], md: t.raw.trim() }
  })
  // A heading's section runs to the next heading at its level or above.
  tokens.forEach((t, i) => {
    if (t.type !== 'heading' || !blocks[String(i)]) return
    const depth = (t as Tokens.Heading).depth
    let end = i + 1
    while (end < tokens.length && !(tokens[end].type === 'heading' && (tokens[end] as Tokens.Heading).depth <= depth)) end++
    blocks[String(i)] = {
      ids: idsOf.slice(i, end).flat(),
      md: tokens
        .slice(i, end)
        .map((x) => x.raw)
        .join('')
        .trim(),
    }
  })
  return { html: parts.filter(Boolean).join('\n'), blocks }
}

/**
 * A document's text as editor HTML. Agents may write a document in Markdown or HTML; either way it is stored
 * as HTML so it can be edited like a normal document. A leading heading that repeats the title is dropped
 * (the title shows above the text).
 */
export function toDocHtml(text: string, title?: string): string {
  const src = (text || '').trim()
  if (!src) return ''
  let html = isHtmlBody(src) ? sanitizeHtml(src) : markdownToHtml(src)
  const lead = /^\s*<h1[^>]*>([\s\S]*?)<\/h1>\s*/i.exec(html)
  if (lead && title && htmlToPlainText(lead[1]).toLowerCase() === title.trim().toLowerCase()) html = html.slice(lead[0].length)
  return html.trim()
}

export function ensureHtmlBody(body: string): string {
  const trimmed = (body || '').trim()
  if (!trimmed) return ''
  if (isHtmlBody(trimmed)) return sanitizeHtml(trimmed)
  return markdownToHtml(trimmed)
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

/** Rewrite 0.3 card links (`<a data-canvas-link … data-target-id="X">`) as section links; Q&A links become plain text. */
export function convertLegacyLinks(html: string, exists: (id: string) => boolean): string {
  return (html || '').replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (whole, attrs: string, inner: string) => {
    if (/data-section-link=/.test(attrs) || /data-web-link=/.test(attrs)) return whole
    const target = /data-target-id="([^"]+)"/.exec(attrs)?.[1] ?? sectionIdFromHref(/href="([^"]+)"/.exec(attrs)?.[1] ?? '')
    if (target && exists(decodeHtmlEntities(target))) return sectionLink(decodeHtmlEntities(target), inner)
    if (/data-canvas-link=|href="(?:qa|el):/.test(attrs)) return inner
    return whole
  })
}

/** Plan HTML for prompts: widget source code removed (agents see that a widget exists, not its code). */
export function compactForPrompt(html: string, max = 6000): string {
  const out = (html || '')
    .replace(/\sdata-code="[^"]*"/gi, ' data-code="(omitted)"')
    .replace(/<img\b[^>]*src="data:[^"]*"[^>]*>/gi, '<img alt="(inline image)">')
  return out.length > max ? out.slice(0, max) + ' …(truncated)' : out
}

const squash = (s: string) => decodeHtmlEntities(s).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase()

/** True when the plan's text still contains the quoted passage (whitespace and quote style ignored). */
export function containsQuote(html: string, quote: string): boolean {
  const q = squash(quote)
  return Boolean(q) && squash(htmlToPlainText(html)).includes(q)
}

/** Agent text that may be Markdown or HTML → sanitized HTML. */
export function toHtml(text: string): string {
  return ensureHtmlBody(String(text ?? ''))
}
