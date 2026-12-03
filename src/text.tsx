// Markdown on node cards: text, links, images and HTML visuals.
import React, { useMemo, useState } from 'react'
import { Lexer } from 'marked'
import type { Token, Tokens } from 'marked'
import { ExternalLink, FileText, Folder } from 'lucide-react'
import { Embed, MissingEmbed } from './embed'
import { resolveAsset, resolveNodeLink, resolvePlanPath } from './planfs'

type Raw = { call: (op: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; value?: unknown; error?: string }> }
const files = (globalThis as { files?: Raw }).files

export type PlanContext = {
  project: string
  nodeDir: string
  assets?: Record<string, string>
  areas?: { id: string; name: string }[]
  onNavigate?: (nodeId: string) => void
}

async function filesCall(op: string, args: Record<string, unknown>) {
  if (!files) throw new Error('Only available in the desktop app')
  const r = await files.call(op, args)
  if (!r.ok) throw new Error(r.error || 'Failed')
}

type Env = { plan?: PlanContext; onError?: (msg: string) => void }
const decode = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e as 'amp']!)

function Link({ href, children, env }: { href: string; children: React.ReactNode; env: Env }) {
  const web = /^https?:\/\//i.test(href)
  const explicitRepo = /^(repo|file):/i.test(href)
  const node = !web && !explicitRepo && env.plan?.areas && env.plan.onNavigate ? resolveNodeLink(href, env.plan.nodeDir, env.plan.areas) : undefined
  if (node) {
    return (
      <a
        href="#"
        className="plink node"
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          env.plan!.onNavigate!(node.id)
        }}
        title={`Open ${node.name}`}
      >
        <Folder size={11} />
        {children}
      </a>
    )
  }
  const filePath = explicitRepo ? href.replace(/^(repo|file):/i, '') : !web && !/^[a-z]+:/i.test(href) ? href : undefined
  if (!web && !filePath) return <span className="plink">{children}</span>
  const go = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const p = web
      ? filesCall('openLink', { url: href })
      : filePath && env.plan
        ? filesCall('revealPlan', { project: env.plan.project, path: resolvePlanPath(env.plan.nodeDir, filePath) ?? filePath })
        : Promise.reject(new Error('No folder connected'))
    p.catch((err: Error) => env.onError?.(err.message))
  }
  return (
    <a href={web ? href : '#'} className={'plink ' + (web ? 'web' : 'file')} onClick={go} title={web ? href : `Show ${filePath} in Finder`}>
      {filePath && <FileText size={11} />}
      {children}
      {web && <ExternalLink size={10} />}
    </a>
  )
}

function inline(tokens: Token[] | undefined, env: Env): React.ReactNode {
  return (tokens ?? []).map((t, i) => {
    switch (t.type) {
      case 'strong':
        return <strong key={i}>{inline((t as Tokens.Strong).tokens, env)}</strong>
      case 'em':
        return <em key={i}>{inline((t as Tokens.Em).tokens, env)}</em>
      case 'del':
        return <del key={i}>{inline((t as Tokens.Del).tokens, env)}</del>
      case 'codespan':
        return <code key={i}>{decode((t as Tokens.Codespan).text)}</code>
      case 'br':
        return <br key={i} />
      case 'link':
        return (
          <Link key={i} href={(t as Tokens.Link).href} env={env}>
            {inline((t as Tokens.Link).tokens, env)}
          </Link>
        )
      case 'image': {
        const { href, text } = t as Tokens.Image
        const title = decode(text)
        const path = env.plan && resolveAsset(href, env.plan.nodeDir, env.plan.assets ?? {})
        return path === undefined ? <MissingEmbed key={i} title={title} href={href} />
          : <Embed key={i} project={env.plan!.project} path={path} id={env.plan!.assets![path]} title={title} />
      }
      case 'text':
        return 'tokens' in t && t.tokens ? <React.Fragment key={i}>{inline(t.tokens, env)}</React.Fragment> : decode((t as Tokens.Text).text)
      case 'escape':
        return (t as Tokens.Escape).text
      default:
        return 'text' in t ? decode(String(t.text)) : null
    }
  })
}

export function NodeText({ text, plan }: { text: string; plan?: PlanContext }) {
  const tokens = useMemo(() => Lexer.lexInline(text), [text])
  const [error, setError] = useState('')
  return (
    <span className="nodetext">
      {inline(tokens, { plan, onError: setError })}
      {error && <small role="alert">{error}</small>}
    </span>
  )
}

function blocks(tokens: Token[], env: Env): React.ReactNode {
  return tokens.map((t, i) => {
    switch (t.type) {
      case 'space':
      case 'def':
        return null
      case 'heading':
        return <h4 key={i}>{inline((t as Tokens.Heading).tokens, env)}</h4>
      case 'paragraph':
        return <p key={i}>{inline((t as Tokens.Paragraph).tokens, env)}</p>
      case 'code':
        return <pre key={i}><code>{(t as Tokens.Code).text}</code></pre>
      case 'blockquote':
        return <blockquote key={i}>{blocks((t as Tokens.Blockquote).tokens, env)}</blockquote>
      case 'hr':
        return <hr key={i} />
      case 'list': {
        const list = t as Tokens.List
        const items = list.items.map((item, n) => <li key={n}>{blocks(item.tokens, env)}</li>)
        return list.ordered ? <ol key={i} start={list.start || 1}>{items}</ol> : <ul key={i}>{items}</ul>
      }
      case 'checkbox':
        return (t as Tokens.Checkbox).checked ? '☑ ' : '☐ '
      case 'table': {
        const table = t as Tokens.Table
        return <div className="node-table" key={i}><table>
          <thead><tr>{table.header.map((c, n) => <th key={n}>{inline(c.tokens, env)}</th>)}</tr></thead>
          <tbody>{table.rows.map((row, n) => <tr key={n}>{row.map((c, m) => <td key={m}>{inline(c.tokens, env)}</td>)}</tr>)}</tbody>
        </table></div>
      }
      case 'text':
        return <React.Fragment key={i}>{inline([t], env)}</React.Fragment>
      default:
        // Raw HTML stays text. Visuals are separate files.
        return <p key={i}>{t.raw.trim()}</p>
    }
  })
}

/** The free-form part of a node. */
export function NodePage({ text, plan }: { text: string; plan?: PlanContext }) {
  const tokens = useMemo(() => Lexer.lex(text), [text])
  const [error, setError] = useState('')
  return <div className="node-page">{blocks(tokens, { plan, onError: setError })}{error && <small role="alert">{error}</small>}</div>
}
