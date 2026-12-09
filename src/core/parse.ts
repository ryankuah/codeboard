// Agent replies are Markdown. A reply can write either:
// - a Markdown document between <<<ARTIFACT: Title>>> and <<<END_ARTIFACT>>>
// - an interactive HTML element between <<<HTML_ELEMENT: Title>>> and <<<END_HTML_ELEMENT>>>

export type ParsedArtifact = { kind: 'doc' | 'html'; title: string; body: string }
export type Reply = { text: string; artifact?: ParsedArtifact }

const HTML_ELEMENT = /<<<\s*HTML_ELEMENT\s*:?\s*(.*?)\s*>>>\s*\n([\s\S]*?)\n?\s*<<<\s*END_HTML_ELEMENT\s*>>>/i
const ARTIFACT = /<<<\s*ARTIFACT\s*:?\s*(.*?)\s*>>>\s*\n([\s\S]*?)\n?\s*<<<\s*END_ARTIFACT\s*>>>/i

export function parseReply(raw: string): Reply {
  const src = String(raw ?? '').replace(/\r\n/g, '\n')

  const hm = HTML_ELEMENT.exec(src)
  if (hm) {
    let body = hm[2].trim()
    const fenced = /^```(?:html|htm)?\n([\s\S]*?)\n```$/i.exec(body)
    if (fenced) body = fenced[1].trim()
    const htmlTitle = /<title>([^<]+)<\/title>/i.exec(body)?.[1] ?? /<h[12][^>]*>([^<]+)<\/h[12]>/i.exec(body)?.[1]
    const title = (hm[1] || htmlTitle || '').replace(/^["“]|["”]$/g, '').trim() || 'Interactive Element'
    const text = (src.slice(0, hm.index) + src.slice(hm.index + hm[0].length)).replace(/\n{3,}/g, '\n\n').trim()
    return { text, artifact: body ? { kind: 'html', title, body } : undefined }
  }

  const m = ARTIFACT.exec(src)
  if (!m) return { text: src.trim() }
  let body = m[2].trim()
  // Tolerate the artifact wrapped in a ```markdown fence.
  const fenced = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/i.exec(body)
  if (fenced) body = fenced[1].trim()
  const heading = /^#\s+(.+)$/m.exec(body)?.[1]
  const title = (m[1] || heading || '').replace(/^["“]|["”]$/g, '').trim() || 'Untitled'
  const text = (src.slice(0, m.index) + src.slice(m.index + m[0].length)).replace(/\n{3,}/g, '\n\n').trim()
  return { text, artifact: body ? { kind: 'doc', title, body } : undefined }
}

/** A short title for a thread from its first message. */
export function titleFrom(text: string): string {
  const line = text.trim().split('\n')[0].replace(/\s+/g, ' ')
  return line.length > 60 ? line.slice(0, 57).trimEnd() + '…' : line || 'New thread'
}
