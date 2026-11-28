// Inline markdown for node card bullets: bold, italic, code, and clickable links.
import React, { useMemo, useState } from 'react'
import { Lexer } from 'marked'
import type { Token, Tokens } from 'marked'
import { ExternalLink, FileText, Folder } from 'lucide-react'
import { resolveNodeLink, resolvePlanPath } from './planfs'

type Raw = { call: (op: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; value?: unknown; error?: string }> }
const files = (globalThis as { files?: Raw }).files

export type PlanContext = {
  project: string
  nodeDir: string
  areas?: { id: string; name: string }[]
  onNavigate?: (nodeId: string) => void
}

async function filesCall(op: string, args: Record<string, unknown>) {
  if (!files) throw new Error('Only available in the desktop app')
  const r = await files.call(op, args)
  if (!r.ok) throw new Error(r.error || 'Failed')
}

type Env = { root?: string; plan?: PlanContext; onError?: (msg: string) => void }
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
  const repoFile = explicitRepo ? href.replace(/^(repo|file):/i, '') : !web && !/^[a-z]+:/i.test(href) ? href : undefined
  if (!web && !repoFile) return <span className="plink">{children}</span>
  const go = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const p = web
      ? filesCall('openLink', { url: href })
      : repoFile && env.root
        ? filesCall('reveal', { root: env.root, path: repoFile })
        : repoFile && env.plan
          ? filesCall('revealPlan', { project: env.plan.project, path: resolvePlanPath(env.plan.nodeDir, repoFile) ?? repoFile })
          : Promise.reject(new Error('No folder connected'))
    p.catch((err: Error) => env.onError?.(err.message))
  }
  return (
    <a href={web ? href : '#'} className={'plink ' + (web ? 'web' : 'file')} onClick={go} title={web ? href : `Show ${repoFile} in Finder`}>
      {repoFile && <FileText size={11} />}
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
      case 'text':
        return 'tokens' in t && t.tokens ? <React.Fragment key={i}>{inline(t.tokens, env)}</React.Fragment> : decode((t as Tokens.Text).text)
      case 'escape':
        return (t as Tokens.Escape).text
      default:
        return 'text' in t ? decode(String(t.text)) : null
    }
  })
}

export function NodeText({ text, root, plan }: { text: string; root?: string; plan?: PlanContext }) {
  const tokens = useMemo(() => Lexer.lexInline(text), [text])
  const [error, setError] = useState('')
  return (
    <span className="nodetext">
      {inline(tokens, { root, plan, onError: setError })}
      {error && <small role="alert">{error}</small>}
    </span>
  )
}
