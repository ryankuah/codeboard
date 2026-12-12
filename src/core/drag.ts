// What a drag out of a reply carries, and what it is: prose, a code block (a shell command or not), or one image.
// Drop targets (docs, terminals, threads, sheets, Word documents, the board) decide from this what a drop does.
// Pure: shared by the renderer and unit tests.
import { soleImage } from './images.ts'

export type DroppedContent =
  | { type: 'text'; markdown: string }
  | { type: 'code'; markdown: string; code: string; lang: string; shell: boolean }
  | { type: 'image'; markdown: string; src: string; alt: string }

const SHELL_LANGS = new Set(['bash', 'sh', 'zsh', 'shell', 'console', 'terminal', 'fish', 'shellsession', 'ps1', 'powershell'])

/** Strip prompt markers ("$ ", "% ", "> ") that docs put in front of commands. */
export function stripPrompts(code: string): string {
  const lines = code.split('\n')
  const prompted = lines.filter((l) => /^\s*[$%>]\s/.test(l))
  // Console transcripts mix commands with their output: keep only the commands.
  if (prompted.length) return prompted.map((l) => l.replace(/^\s*[$%>]\s/, '')).join('\n')
  return code
}

/** Does this code look like commands to type into a shell? */
function looksLikeShell(lang: string, code: string): boolean {
  if (!stripPrompts(code).trim()) return false
  if (SHELL_LANGS.has(lang)) return true
  if (lang) return false
  const lines = code.split('\n').filter((l) => l.trim())
  if (!lines.length || lines.length > 12) return false
  if (lines.every((l) => /^\s*[$%]\s/.test(l))) return true
  // A bare block of a few lines starting with familiar tools.
  return lines.every((l) => /^\s*(npm|npx|pnpm|yarn|bun|node|deno|python3?|pip3?|uv|git|cd|ls|cat|mkdir|rm|cp|mv|curl|wget|brew|make|cargo|go|docker|kubectl|export|source|chmod|echo|touch|open|code|xcodebuild|swift|gradle|\.\/)\b/.test(l))
}

/** Classify Markdown dragged out of a reply (picked blocks, or selected text). */
export function classifyDropContent(raw: string): DroppedContent {
  const markdown = raw.replace(/\r\n/g, '\n').trim()
  const fence = /^(`{3,}|~{3,})([\w+-]*)[^\n]*\n([\s\S]*?)\n\1$/.exec(markdown)
  if (fence && !new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*$`, 'm').test(fence[3])) {
    const lang = fence[2].toLowerCase()
    const code = fence[3]
    return { type: 'code', markdown, code, lang, shell: looksLikeShell(lang, code) }
  }
  const img = soleImage(markdown)
  if (img) return { type: 'image', markdown, src: img.src, alt: img.alt }
  return { type: 'text', markdown }
}

/** The command a code drop types into a terminal (prompt markers removed, trailing newlines trimmed). */
export function commandOf(c: Extract<DroppedContent, { type: 'code' }>): string {
  return stripPrompts(c.code).replace(/\n+$/, '')
}

/**
 * Reply text dropped into a thread's message box: code stays a fenced block, prose is quoted, so the next message shows
 * what it's about.
 */
export function composerTextOf(c: DroppedContent): string {
  if (c.type === 'code' || c.type === 'image') return c.markdown
  if (!c.markdown) return ''
  return c.markdown
    .split('\n')
    .map((l) => (l.trim() ? `> ${l}` : '>'))
    .join('\n')
}

/**
 * Rows of cells from dropped content, for a spreadsheet: a Markdown table fills a range, other lines fill a column
 * (a CSV-looking block is split on commas or tabs).
 */
export function cellsOf(c: DroppedContent): string[][] {
  const text = c.type === 'code' ? c.code : c.markdown
  const lines = text.split('\n').filter((l) => l.trim())
  const table = lines.filter((l) => /^\s*\|.*\|\s*$/.test(l))
  if (table.length >= 2 && table.length === lines.length) {
    return table
      .filter((l) => !/^\s*\|(\s*:?-{2,}:?\s*\|)+\s*$/.test(l))
      .map((l) =>
        l
          .trim()
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((cell) => cell.trim().replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1')),
      )
  }
  const sep = lines.every((l) => l.includes('\t')) ? '\t' : c.type === 'code' && lines.every((l) => l.includes(',')) ? ',' : null
  if (sep) return lines.map((l) => l.split(sep).map((x) => x.trim()))
  return lines.map((l) => [l.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').trim()])
}
