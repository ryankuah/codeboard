// Renders an element's Markdown body, tables, inline element links, AI question highlights,
// native visual charts (timeline, bar, flow), and board asset embeds.
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Lexer } from 'marked'
import type { Token, Tokens } from 'marked'
import { ArrowRight, ExternalLink, Maximize2, MessageCircleQuestion, Sparkles, X } from 'lucide-react'
import { findInlineLinks, parseCanvasHref } from './canvas-model'
import type { CanvasElement, ParsedCanvasLink, QuestionThread } from './canvas-model'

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

const decodeHtml = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e as 'amp']!)

function BoardEmbed({ boardId, filename, title }: { boardId: string; filename: string; title: string }) {
  const isHtml = /\.html$/i.test(filename)
  const src = `board-asset://${encodeURIComponent(boardId)}/${encodeURIComponent(filename)}`
  const [height, setHeight] = useState(220)
  const [large, setLarge] = useState(false)
  const frame = useRef<HTMLIFrameElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    if (!isHtml) return
    function onMsg(event: MessageEvent) {
      if (event.source !== frame.current?.contentWindow || !event.data?.codeboard) return
      if (typeof event.data.height === 'number' && event.data.height > 0) {
        setHeight(Math.min(Math.max(event.data.height, 80), 900))
      }
    }
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [isHtml])

  useEffect(() => {
    if (large) dialog.current?.showModal()
    else dialog.current?.close()
  }, [large])

  return (
    <>
      <span className={`board-embed ${isHtml ? 'visual' : 'image'}`}>
        {isHtml ? (
          <iframe ref={frame} src={src} title={title || filename} style={{ height }} />
        ) : (
          <img src={src} alt={title || filename} />
        )}
        <span className="board-embed-cap">
          <span>{title || filename}</span>
          <button
            type="button"
            className="iconbtn"
            aria-label={`Enlarge ${title || filename}`}
            onClick={(e) => {
              e.stopPropagation()
              setLarge(true)
            }}
          >
            <Maximize2 size={12} />
          </button>
        </span>
      </span>
      <dialog ref={dialog} className="modal embed-dialog" aria-label={title || filename} onClose={() => setLarge(false)}>
        {large && (
          <>
            <div className="modalhead">
              <span>{title || filename}</span>
              <button type="button" className="iconbtn" aria-label="Close" onClick={() => setLarge(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="embed-large">
              {isHtml ? <iframe src={src} title={title || filename} style={{ height: Math.max(height, 520) }} /> : <img src={src} alt={title || filename} />}
            </div>
          </>
        )}
      </dialog>
    </>
  )
}

function TimelineBlock({ text, env }: { text: string; env: RenderEnv }) {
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
    <div className="viz-block viz-timeline" role="region" aria-label="Timeline chart">
      <div className="viz-timeline-track">
        {items.map((item, idx) => {
          const linked = item.parsed?.targetId && env.elementsById.has(item.parsed.targetId)
          const isBoard = item.label.includes('◇')
          return (
            <button
              key={idx}
              type="button"
              className={`viz-step${linked ? ' clickable' : ''}${isBoard ? ' board-stop' : ''}`}
              disabled={!linked}
              title={linked ? `Peek ${env.elementsById.get(item.parsed!.targetId!)?.title}` : item.label}
              onClick={(e) => {
                if (!linked || !item.parsed || !env.onActivateLink) return
                e.stopPropagation()
                env.onActivateLink({
                  elementId: env.elementId,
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
      const [expr, edgeLabel = ''] = line.split(':').map((p) => p.trim())
      const parts = expr.split(/\s*->\s*/).filter(Boolean)
      return { parts, edgeLabel }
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
              <span className="viz-flow-node">{inlineTokens(Lexer.lexInline(part), env)}</span>
            </React.Fragment>
          ))}
        </div>
      ))}
    </div>
  )
}

function CanvasLink({
  href,
  title,
  labelText,
  children,
  env,
}: {
  href: string
  title?: string | null
  labelText: string
  children: React.ReactNode
  env: RenderEnv
}) {
  const parsed = parseCanvasHref(href, title)
  if (parsed) {
    const anchorIndex = env.nextAnchorIndex(href, labelText)
    const targetEl = parsed.targetId ? env.elementsById.get(parsed.targetId) : undefined
    const pendingQa = parsed.qaIds.some((id) => env.questions[id]?.status === 'pending')
    const hasMissing = Boolean(parsed.targetId && !targetEl)
    const kindClass =
      parsed.kind === 'both' ? 'clink-both' : parsed.kind === 'question' ? 'clink-question' : 'clink-element'
    const tooltipParts: string[] = []
    if (targetEl) {
      tooltipParts.push(parsed.relationship ? `${parsed.relationship} → ${targetEl.title}` : `Peek ${targetEl.title}`)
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
        className={`clink ${kindClass}${pendingQa ? ' is-pending' : ''}${hasMissing ? ' is-missing' : ''}`}
        data-clink-kind={parsed.kind}
        data-anchor-index={anchorIndex !== undefined ? String(anchorIndex) : undefined}
        data-target-id={parsed.targetId}
        data-rel={parsed.relationship}
        title={tooltipParts.join(' · ')}
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          env.onActivateLink?.({
            elementId: env.elementId,
            anchorIndex,
            label: labelText,
            parsed,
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

function plainTextOf(tokens: Token[] | undefined): string {
  return (tokens ?? [])
    .map((t) => {
      if ('tokens' in t && Array.isArray(t.tokens)) return plainTextOf(t.tokens)
      if ('text' in t && typeof t.text === 'string') return decodeHtml(t.text)
      return ''
    })
    .join('')
}

function inlineTokens(tokens: Token[] | undefined, env: RenderEnv): React.ReactNode {
  return (tokens ?? []).map((t, i) => {
    switch (t.type) {
      case 'strong':
        return <strong key={i}>{inlineTokens((t as Tokens.Strong).tokens, env)}</strong>
      case 'em':
        return <em key={i}>{inlineTokens((t as Tokens.Em).tokens, env)}</em>
      case 'del':
        return <del key={i}>{inlineTokens((t as Tokens.Del).tokens, env)}</del>
      case 'codespan':
        return <code key={i}>{decodeHtml((t as Tokens.Codespan).text)}</code>
      case 'br':
        return <br key={i} />
      case 'link': {
        const link = t as Tokens.Link
        const labelText = plainTextOf(link.tokens) || decodeHtml(link.text)
        return (
          <CanvasLink key={i} href={link.href} title={link.title} labelText={labelText} env={env}>
            {inlineTokens(link.tokens, env)}
          </CanvasLink>
        )
      }
      case 'image': {
        const img = t as Tokens.Image
        return <BoardEmbed key={i} boardId={env.boardId} filename={img.href} title={decodeHtml(img.text)} />
      }
      case 'text':
        return 'tokens' in t && t.tokens ? (
          <React.Fragment key={i}>{inlineTokens(t.tokens, env)}</React.Fragment>
        ) : (
          decodeHtml((t as Tokens.Text).text)
        )
      case 'escape':
        return (t as Tokens.Escape).text
      default:
        return 'text' in t ? decodeHtml(String(t.text)) : null
    }
  })
}

function blockTokens(tokens: Token[], env: RenderEnv): React.ReactNode {
  return tokens.map((t, i) => {
    switch (t.type) {
      case 'space':
      case 'def':
        return null
      case 'heading': {
        const h = t as Tokens.Heading
        if (h.depth <= 2) return <h3 key={i}>{inlineTokens(h.tokens, env)}</h3>
        return <h4 key={i}>{inlineTokens(h.tokens, env)}</h4>
      }
      case 'paragraph':
        return <p key={i}>{inlineTokens((t as Tokens.Paragraph).tokens, env)}</p>
      case 'code': {
        const code = t as Tokens.Code
        const lang = (code.lang || '').trim().toLowerCase()
        if (lang === 'timeline') return <TimelineBlock key={i} text={code.text} env={env} />
        if (lang === 'bar' || lang === 'chart') return <BarChartBlock key={i} text={code.text} />
        if (lang === 'flow') return <FlowBlock key={i} text={code.text} env={env} />
        return (
          <pre key={i}>
            <code>{code.text}</code>
          </pre>
        )
      }
      case 'blockquote':
        return <blockquote key={i}>{blockTokens((t as Tokens.Blockquote).tokens, env)}</blockquote>
      case 'hr':
        return <hr key={i} />
      case 'list': {
        const list = t as Tokens.List
        const items = list.items.map((item, n) => <li key={n}>{blockTokens(item.tokens, env)}</li>)
        return list.ordered ? (
          <ol key={i} start={list.start || 1}>
            {items}
          </ol>
        ) : (
          <ul key={i}>{items}</ul>
        )
      }
      case 'checkbox':
        return (t as Tokens.Checkbox).checked ? '☑ ' : '☐ '
      case 'table': {
        const table = t as Tokens.Table
        return (
          <div className="rich-table-wrap" key={i}>
            <table>
              <thead>
                <tr>
                  {table.header.map((cell, n) => (
                    <th key={n}>{inlineTokens(cell.tokens, env)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((row, n) => (
                  <tr key={n}>
                    {row.map((cell, m) => (
                      <td key={m}>{inlineTokens(cell.tokens, env)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      }
      case 'text':
        return <React.Fragment key={i}>{inlineTokens([t], env)}</React.Fragment>
      default:
        return <p key={i}>{t.raw.trim()}</p>
    }
  })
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
  const tokens = useMemo(() => Lexer.lex(body), [body])
  const anchors = useMemo(() => findInlineLinks(body), [body])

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

  return <div className="rich-body">{blockTokens(tokens, env)}</div>
}
