import { Lexer, walkTokens } from 'marked'
import type { Area } from './model.ts'
import { resolveNodeLink } from './planfs.ts'

/** Named relationships take precedence over a second mention of the same node. */
export function authoredRelationships(from: Area, areas: Area[]) {
  const edges = (from.groups ?? []).flatMap(group =>
    group.nodes.map(target => ({ target, reason: group.name || 'relates to' })))
  const named = new Set(edges.map(edge => edge.target))
  const mentions = new Set(from.items?.flatMap(item => item.tags ?? []))
  const content = [from.summary, ...(from.items ?? []).map(item => item.text),
    ...(from.variations ?? []).map(rule => rule.text), from.page].filter(Boolean).join('\n\n')
  walkTokens(Lexer.lex(content), token => {
    if (token.type !== 'link') return
    const node = resolveNodeLink(token.href, from.id, areas)
    if (node) mentions.add(node.id)
  })
  for (const target of mentions) {
    if (target !== from.id && !named.has(target)) edges.push({ target, reason: 'references' })
  }
  return edges
}
