// File-backed cards: a card is a view of a real file. board.json keeps the layout, the title and the path; the file
// is the single source of truth. Pure helpers (no Node or DOM), shared by the renderer, the runner and unit tests.
import type { Board, Card, CardKind } from './model.ts'
import { cardOf, isRunning, isThreadCard, threadPropsOf } from './model.ts'

/** Where new files go, relative to the project folder. */
export const FILES_DIR = '.codeboard/files'

/** How a card kind maps to files (declared on its core spec in the card registry). */
export type CardFileSpec = {
  /** Lower-case extensions without the dot, e.g. ['md', 'markdown', 'txt']. */
  extensions: string[]
  /** Read and written as bytes (Office files, PDF) rather than UTF-8 text. */
  binary?: boolean
  /** Extension for files created from the "New" menu; omit if the kind can't create files. */
  newExtension?: string
  /** Binary Office formats can't be merged, so a running agent turn locks the file. */
  lockable?: boolean
  /** Viewer only (PDF, slides): the card never writes the file. */
  readOnly?: boolean
}

export type FileProps = { file?: string }

/** Extension without the dot, lower-cased ('' when there is none). */
export function extOf(filePath: string): string {
  const base = baseName(filePath)
  const i = base.lastIndexOf('.')
  return i > 0 ? base.slice(i + 1).toLowerCase() : ''
}

export function baseName(filePath: string): string {
  const parts = filePath.split(/[\\/]/)
  return parts[parts.length - 1] || ''
}

export function dirName(filePath: string): string {
  const i = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return i >= 0 ? filePath.slice(0, i) : ''
}

/** File name without its extension: the card title for an opened file. */
export function titleFromPath(filePath: string): string {
  const base = baseName(filePath)
  const i = base.lastIndexOf('.')
  return (i > 0 ? base.slice(0, i) : base) || 'Untitled'
}

export function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')
}

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+/g, '/')
}

function joinPath(a: string, b: string): string {
  if (!a) return b
  return `${a.replace(/[\\/]+$/, '')}/${b.replace(/^[\\/]+/, '')}`
}

/** The card's file as stored in board.json, or undefined for a card that isn't file-backed. */
export function cardFileOf(card: Card | undefined): string | undefined {
  const f = (card?.props as FileProps | undefined)?.file
  return typeof f === 'string' && f.trim() ? f.trim() : undefined
}

/** Absolute path of a stored file path: project-relative paths resolve against the project folder. */
export function resolveFilePath(codebasePath: string | undefined, file: string): string {
  if (isAbsolutePath(file) || !codebasePath) return file
  return normalizeSlashes(joinPath(codebasePath, file))
}

/** How to store an absolute path: relative inside the project folder (so the board survives a clone), else absolute. */
export function toStoredPath(codebasePath: string | undefined, absPath: string): string {
  if (!codebasePath) return absPath
  const root = normalizeSlashes(codebasePath).replace(/\/$/, '')
  const p = normalizeSlashes(absPath)
  return p.startsWith(root + '/') ? p.slice(root.length + 1) : absPath
}

/** The card's file as an absolute path. */
export function cardAbsPath(card: Card | undefined, codebasePath: string | undefined): string | undefined {
  const f = cardFileOf(card)
  return f ? resolveFilePath(codebasePath, f) : undefined
}

/** A safe, readable file name stem from a title. */
export function slugForFile(title: string): string {
  const s = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[\\/:*?"<>|#%{}^~[\]`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .replace(/[. ]+$/, '')
  return s || 'Untitled'
}

/** First free path `<dir>/<stem>.<ext>`, then `<stem> 2.<ext>`, … against `taken` (lower-cased absolute or relative paths). */
export function uniqueFilePath(dir: string, stem: string, ext: string, taken: Set<string>): string {
  for (let n = 1; n < 1000; n++) {
    const candidate = joinPath(dir, `${stem}${n === 1 ? '' : ` ${n}`}${ext ? `.${ext}` : ''}`)
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return joinPath(dir, `${stem} ${Date.now()}.${ext}`)
}

/** Stored path for a brand-new file: `.codeboard/files/<title>.<ext>`, unique among the board's cards. */
export function newFilePath(board: Board, title: string, ext: string): string {
  const taken = new Set(board.cards.map((c) => cardFileOf(c)?.toLowerCase()).filter(Boolean) as string[])
  return uniqueFilePath(FILES_DIR, slugForFile(title), ext, taken)
}

/** Where a renamed card's file goes: same folder and extension, new stem. */
export function renamedFilePath(file: string, title: string): string {
  const ext = extOf(file)
  const dir = dirName(file)
  const name = `${slugForFile(title)}${ext ? `.${ext}` : ''}`
  return dir ? `${dir}/${name}` : name
}

/** The live (non-archived) card already showing this file, if any, so opening it twice focuses that card. */
export function findCardForFile(board: Board, codebasePath: string | undefined, absPath: string): Card | undefined {
  const want = normalizeSlashes(absPath).toLowerCase()
  return board.cards.find((c) => {
    const p = cardAbsPath(c, codebasePath)
    return Boolean(p) && !c.archived && normalizeSlashes(p!).toLowerCase() === want
  })
}

/** Is this card one whose content lives in a file it points at? */
export function isFileBacked(card: Card | undefined): boolean {
  return Boolean(cardFileOf(card))
}

/** Lookup table from extension to card kind, built from the registry's `files` specs. */
export function fileKindFor(specs: Array<{ kind: CardKind; files?: CardFileSpec }>, filePath: string): CardKind | undefined {
  const ext = extOf(filePath)
  if (!ext) return undefined
  for (const s of specs) if (s.files?.extensions.includes(ext)) return s.kind
  return undefined
}

/**
 * What to do when the watcher reports the file changed on disk.
 *  - 'ignore': the disk content is what the card already has (our own save, or a no-op touch).
 *  - 'reload': the card has no unsaved edits, so show the new disk content.
 *  - 'conflict': the card has unsaved edits and the disk moved underneath them: ask Reload / Keep mine.
 */
export function decideExternalChange(input: { diskHash: string; baseHash: string | undefined; dirty: boolean }): 'ignore' | 'reload' | 'conflict' {
  if (input.diskHash === input.baseHash) return 'ignore'
  return input.dirty ? 'conflict' : 'reload'
}

/** How a doc card's file is read and written: `.txt` as plain lines, everything else as Markdown. */
export function docFileFormat(filePath: string): 'markdown' | 'text' {
  return extOf(filePath) === 'txt' ? 'text' : 'markdown'
}

/**
 * The thread holding a binary Office file's lock: a thread whose turn is running and whose latest message references
 * the file card. Office files can't be merged, so while it holds the lock the card is read-only and other threads'
 * turns that reference the same file wait (see Runner). When several running turns reference it, the one that started
 * first holds it; the others are queued behind it.
 */
export function fileLockOf(board: Board, cardId: string, exceptThreadId?: string): { threadId: string; title: string } | undefined {
  let best: { threadId: string; title: string; at: number } | undefined
  for (const t of board.cards) {
    if (t.archived || !isThreadCard(t) || t.id === exceptThreadId || !isRunning(t)) continue
    const msgs = threadPropsOf(t).messages
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user')
    if (!lastUser?.refs?.some((r) => r.id === cardId)) continue
    const at = lastUser.at ?? 0
    if (!best || at < best.at) best = { threadId: t.id, title: t.title, at }
  }
  return best ? { threadId: best.threadId, title: best.title } : undefined
}

/** Thread title holding a lock on a file card, from the board (a running turn that referenced it). */
export function lockHolderTitle(board: Board, threadId: string | undefined): string | undefined {
  return threadId ? cardOf(board, threadId)?.title : undefined
}

// ─── Board → disk sync ───
// Board functions stay pure: when one sets a doc or HTML card's `body` (an agent's card_update, a chat drop, a legacy
// reply marker), that body is an outbox. The app writes it to the card's file and then clears it, so board.json only
// ever holds layout, title and path. Docs without a file yet (old boards, docs created before a project had a
// folder) get one under .codeboard/files/.

export type FileSync =
  /** A doc with no file yet: create `.codeboard/files/<title>.md` from its HTML body. */
  | { type: 'create-doc'; cardId: string; title: string; html: string }
  /** A file-backed doc whose body holds new content (HTML) to write to its file. */
  | { type: 'write-doc'; cardId: string; file: string; html: string }
  /** An HTML element whose body holds new source for `.codeboard/elements/<id>/index.html`. */
  | { type: 'write-html'; cardId: string; html: string }

/** What needs writing to disk. `docsToFiles` is false for projects without a folder (their docs stay in board.json). */
export function pendingFileSyncs(board: Board, opts: { docsToFiles: boolean }): FileSync[] {
  const out: FileSync[] = []
  for (const c of board.cards) {
    if (c.kind === 'html') {
      if (c.body) out.push({ type: 'write-html', cardId: c.id, html: c.body })
      continue
    }
    if (c.kind !== 'doc' || !opts.docsToFiles) continue
    const file = cardFileOf(c)
    if (file) {
      if (c.body) out.push({ type: 'write-doc', cardId: c.id, file, html: c.body })
    } else {
      out.push({ type: 'create-doc', cardId: c.id, title: c.title, html: c.body ?? '' })
    }
  }
  return out
}

/**
 * A sync landed on disk: record the doc's new file and clear the body it wrote. If the body changed again while the
 * write was in flight, keep the newer body so the next sync writes it.
 */
export function settleFileSync(board: Board, cardId: string, sentBody: string, file?: string): Board {
  const idx = board.cards.findIndex((c) => c.id === cardId)
  if (idx < 0) return board
  const c = board.cards[idx]
  // updatedAt stays: cards showing the file reload from the watcher's change event, not from a board change.
  const next: Card = { ...c }
  if (file) next.props = { ...(c.props ?? {}), file }
  if ((c.body ?? '') === sentBody) {
    next.body = ''
    if (file || cardFileOf(c)) delete next.format
  }
  const cards = [...board.cards]
  cards[idx] = next
  return { ...board, cards }
}

/** Card kinds whose file changes are locked while an agent turn that references them runs (binary Office files). */
export function lockableFileOf(
  card: Card | undefined,
  codebasePath: string | undefined,
  specOf: (kind: CardKind) => { files?: CardFileSpec } | undefined,
): string | undefined {
  if (!card || !specOf(card.kind)?.files?.lockable) return undefined
  return cardAbsPath(card, codebasePath)
}
