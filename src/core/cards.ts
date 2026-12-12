// Extensible registry of board card types (thread, doc, html, image, video, browser, terminal, and future plugins).
// Kept React-free so core model, runner, and Node unit tests can share one source of truth.
import { toDocHtml } from './html.ts'
import type { BrowserProps, Card, CardKind, ThreadProps } from './model.ts'
import { terminalPropsOf, threadPropsOf } from './model.ts'
import { cardFileOf, fileKindFor } from './files.ts'
import type { CardFileSpec } from './files.ts'
import { IMAGE_EXTENSIONS } from './images.ts'

const DEFAULT_THREAD_W = 640
const DEFAULT_DOC_W = 708
const DEFAULT_HTML_W = 880
const DEFAULT_MEDIA_W = 540
const DEFAULT_BROWSER_W = 960
const DEFAULT_TERMINAL_W = 640
const DEFAULT_DEVTOOLS_W = 540
const DEFAULT_DEVICE_W = 420

export type BrowserContextSnapshot = {
  url: string
  title?: string
  text?: string
  consoleErrors?: string[]
  networkErrors?: string[]
  screenshotAbsPath?: string
}

/** A terminal as agents read it: its state and the screen as text. */
export type TerminalContextSnapshot = {
  cwd?: string
  running: boolean
  command?: string
  exitCode?: number | null
  exited?: boolean
  text: string
}

export type CardCreateSpec = {
  id?: string
  kind: CardKind
  title: string
  body?: string
  asset?: string
  htmlFile?: string
  props?: Record<string, unknown>
  parentId?: string
  lockedToParent?: boolean
  x: number
  y: number
}

export type CardCoreSpec = {
  kind: CardKind
  label: string
  idPrefix: string
  defaultWidth: number
  defaultChildWidth?: number
  deleteLabel: string
  /** File-backed kinds: which files this card type opens and creates (one registry entry per format). */
  files?: CardFileSpec
  /** Normalize a card loaded from disk. */
  normalize?(card: Card): Card
  /** Populate card-specific fields when creating a new card. */
  prepareCreate?(spec: CardCreateSpec, id: string, title: string): Partial<Card>
}

const registry = new Map<string, CardCoreSpec>()

export function registerCardCore(spec: CardCoreSpec): void {
  registry.set(spec.kind, spec)
}

export function getCardCore(kind: string | undefined): CardCoreSpec {
  return (kind ? registry.get(kind) : undefined) ?? registry.get('doc')!
}

function listCardCores(): CardCoreSpec[] {
  return [...registry.values()]
}

/** The viewer that shows a file by default, chosen by its extension through the registry (undefined: none fits). */
export function cardKindForFile(filePath: string): CardKind | undefined {
  return fileKindFor(listCardCores(), filePath)
}

/**
 * Every file card is stored as kind 'file' (board.json keeps the path, and `props.viewer` when the user picked a
 * viewer other than the default). How it is shown comes from a viewer: one registry entry per format (doc, code,
 * pdf, sheet, docx, slides, image, video, audio) plus 'file', the fallback for anything else.
 */
export const FILE_VIEWERS = ['doc', 'code', 'pdf', 'sheet', 'docx', 'slides', 'image', 'video', 'audio', 'file'] as const
export type FileViewer = (typeof FILE_VIEWERS)[number]

export function isFileViewer(kind: string | undefined): kind is FileViewer {
  return Boolean(kind) && (FILE_VIEWERS as readonly string[]).includes(kind!)
}

/** The default viewer for a file: by extension, else the generic file view. */
export function defaultViewerFor(filePath: string): FileViewer {
  const k = cardKindForFile(filePath)
  return isFileViewer(k) ? k : 'file'
}

/** Text formats the code viewer can show raw (besides its own extensions). */
const RAW_TEXT_EXTENSIONS = ['md', 'markdown', 'txt', 'csv', 'tsv', 'svg', 'html', 'htm']

/** Viewers that can show this file ("Open with…"), the default first. */
export function viewersForFile(filePath: string): FileViewer[] {
  const ext = extOfPath(filePath)
  const out: FileViewer[] = [defaultViewerFor(filePath)]
  for (const v of FILE_VIEWERS) {
    if (v === 'file' || out.includes(v)) continue
    if (getCardCore(v).files?.extensions.includes(ext)) out.push(v)
  }
  if (!out.includes('code') && (RAW_TEXT_EXTENSIONS.includes(ext) || getCardCore('code').files?.extensions.includes(ext))) out.push('code')
  if (!out.includes('file')) out.push('file')
  return out
}

function extOfPath(p: string): string {
  const base = p.split(/[\\/]/).pop() || ''
  const i = base.lastIndexOf('.')
  return i > 0 ? base.slice(i + 1).toLowerCase() : ''
}

/** What a stored file card shows: its chosen viewer, else the default for its file (or board asset). */
export function viewerOfFileCard(c: Pick<Card, 'props' | 'asset'>): FileViewer {
  const chosen = (c.props as { viewer?: unknown } | undefined)?.viewer
  if (typeof chosen === 'string' && isFileViewer(chosen)) return chosen
  const file = (c.props as { file?: unknown } | undefined)?.file
  const name = typeof file === 'string' && file ? file : c.asset ?? ''
  return name ? defaultViewerFor(name) : 'file'
}

/** Every extension some viewer opens (for the Open file… dialog filter). */
export function openableExtensions(): string[] {
  return [...new Set(listCardCores().flatMap((s) => s.files?.extensions ?? []))]
}

/** Normalize a user-typed browser URL (localhost defaults to http://, public hosts to https://). */
export function normalizeBrowserUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return 'http://localhost:3000'
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?([/?#]|$)/i.test(trimmed)) {
    return `http://${trimmed}`
  }
  if (/^:\d+([/?#]|$)/.test(trimmed)) {
    return `http://localhost${trimmed}`
  }
  return `https://${trimmed}`
}

/** True when a URL points to a local loopback dev server (safe for automatic agent browser control). */
export function isLocalhostUrl(raw: string | undefined): boolean {
  if (!raw) return false
  try {
    const u = new URL(raw)
    return (u.protocol === 'http:' || u.protocol === 'https:') && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1' || u.hostname === '[::1]')
  } catch {
    return false
  }
}

export function browserPropsOf(card: Card): BrowserProps {
  const p = (card.props ?? {}) as Partial<BrowserProps>
  return {
    url: typeof p.url === 'string' && p.url.trim() ? p.url : 'http://localhost:3000',
    viewportPreset: p.viewportPreset === 'mobile' ? 'mobile' : 'desktop',
    ...(p.allowAgentControl !== undefined ? { allowAgentControl: Boolean(p.allowAgentControl) } : {}),
  }
}

export function browserTitleFromUrl(url: string): string {
  try {
    const u = new URL(url)
    const host = u.port ? `${u.hostname}:${u.port}` : u.hostname
    const path = u.pathname && u.pathname !== '/' ? u.pathname.slice(0, 28) : ''
    return `${host}${path}`
  } catch {
    return 'Browser'
  }
}

// ─── Built-in card types ─────────────────────────────────────────────────────

registerCardCore({
  kind: 'thread',
  label: 'Thread',
  idPrefix: 't',
  defaultWidth: DEFAULT_THREAD_W,
  defaultChildWidth: 460,
  deleteLabel: 'Delete thread…',
  normalize(c) {
    const tp = threadPropsOf(c)
    const messages = tp.messages.map((m) =>
      m.status === 'running' ? { ...m, status: 'failed' as const, error: 'Interrupted when the app closed.' } : m,
    )
    const nextProps: ThreadProps = { ...tp, messages }
    return { ...c, body: '', props: nextProps as unknown as Record<string, unknown> }
  },
  prepareCreate(spec) {
    const nextProps = threadPropsOf({ props: spec.props } as Card)
    return { body: '', props: nextProps as unknown as Record<string, unknown> }
  },
})

registerCardCore({
  kind: 'doc',
  label: 'Document',
  idPrefix: 'a',
  defaultWidth: DEFAULT_DOC_W,
  defaultChildWidth: 520,
  deleteLabel: 'Delete document…',
  files: { extensions: ['md', 'markdown', 'txt'], newExtension: 'md' },
  normalize(c) {
    // A file-backed doc's text is its file; a body here is pending content (HTML) on its way to that file.
    if (cardFileOf(c)) return c.body ? { ...c, body: toDocHtml(c.body, c.title), format: 'html' } : c
    if (c.format !== 'html') {
      return { ...c, body: toDocHtml(c.body ?? '', c.title), format: 'html' }
    }
    return c
  },
  prepareCreate(spec, _id, title) {
    if (cardFileOf({ props: spec.props } as Card)) return { body: '' }
    return { body: toDocHtml(spec.body ?? '', title), format: 'html' }
  },
})

registerCardCore({
  kind: 'html',
  label: 'HTML Element',
  idPrefix: 'el',
  defaultWidth: DEFAULT_HTML_W,
  defaultChildWidth: 580,
  deleteLabel: 'Delete HTML element…',
  prepareCreate(spec, id) {
    return {
      body: spec.body ?? '',
      htmlFile: spec.htmlFile || `.codeboard/elements/${id}/index.html`,
    }
  },
})

export const VIDEO_EXTENSIONS = ['mp4', 'webm', 'mov', 'm4v', 'ogv']
export const AUDIO_EXTENSIONS = ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac']

// Image cards are views of an image file (props.file) like other file cards; older ones and videos keep a file name
// in .codeboard/assets/ (asset). Marks drawn on an image live in its props (see images.ts), never in the file.
function registerMediaCard(kind: 'image' | 'video', label: string) {
  registerCardCore({
    kind,
    label,
    idPrefix: 'm',
    defaultWidth: DEFAULT_MEDIA_W,
    defaultChildWidth: 440,
    deleteLabel: 'Delete media…',
    files: kind === 'image' ? { extensions: IMAGE_EXTENSIONS, binary: true } : { extensions: VIDEO_EXTENSIONS, binary: true, readOnly: true },
    prepareCreate(spec) {
      return { body: spec.body ?? '', ...(spec.asset ? { asset: spec.asset } : {}), ...(spec.props ? { props: spec.props } : {}) }
    },
  })
}

registerMediaCard('image', 'Image')
registerMediaCard('video', 'Video')

registerCardCore({
  kind: 'browser',
  label: 'Browser',
  idPrefix: 'br',
  defaultWidth: DEFAULT_BROWSER_W,
  defaultChildWidth: 560,
  deleteLabel: 'Delete browser…',
  normalize(c) {
    const props = browserPropsOf(c)
    return { ...c, props: { ...(c.props ?? {}), ...props } }
  },
  prepareCreate(spec) {
    const rawUrl = typeof spec.props?.url === 'string' ? spec.props.url : 'http://localhost:3000'
    const url = normalizeBrowserUrl(rawUrl)
    const viewportPreset = spec.props?.viewportPreset === 'mobile' ? 'mobile' : 'desktop'
    return {
      body: '',
      props: { ...(spec.props ?? {}), url, viewportPreset },
    }
  },
})

registerCardCore({
  kind: 'terminal',
  label: 'Terminal',
  idPrefix: 'term',
  defaultWidth: DEFAULT_TERMINAL_W,
  defaultChildWidth: 480,
  deleteLabel: 'Delete terminal…',
  normalize(c) {
    const rest = { ...(c.props ?? {}) }
    delete rest.cwd
    delete rest.command
    return { ...c, body: '', props: { ...rest, ...terminalPropsOf(c) } }
  },
  prepareCreate(spec) {
    return { body: '', props: terminalPropsOf({ props: spec.props } as Card) }
  },
})

registerCardCore({
  kind: 'devtools',
  label: 'DevTools',
  idPrefix: 'dt',
  defaultWidth: DEFAULT_DEVTOOLS_W,
  defaultChildWidth: DEFAULT_DEVTOOLS_W,
  deleteLabel: 'Close DevTools',
  normalize(c) {
    return { ...c, body: '', lockedToParent: true }
  },
  prepareCreate() {
    return { body: '', lockedToParent: true }
  },
})

registerCardCore({
  kind: 'device',
  label: 'Device',
  idPrefix: 'dv',
  defaultWidth: DEFAULT_DEVICE_W,
  defaultChildWidth: DEFAULT_DEVICE_W,
  deleteLabel: 'Delete device card…',
  prepareCreate(spec) {
    // Phones are tall: start the card at a phone-ish height.
    return { body: '', props: spec.props ?? {}, cardH: 780 }
  },
})

// ─── File-backed viewers and editors (the file is the content; board.json keeps only the path) ───

function fileCardCore(spec: { kind: CardKind; label: string; idPrefix: string; width: number; files: CardFileSpec; cardH?: number }): CardCoreSpec {
  return {
    kind: spec.kind,
    label: spec.label,
    idPrefix: spec.idPrefix,
    defaultWidth: spec.width,
    defaultChildWidth: Math.min(spec.width, 620),
    deleteLabel: `Remove ${spec.label.toLowerCase()} card…`,
    files: spec.files,
    prepareCreate(create) {
      return { body: '', props: create.props ?? {}, ...(spec.cardH ? { cardH: spec.cardH } : {}) }
    },
  }
}

const CODE_EXTENSIONS = [
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'json', 'jsonc', 'css', 'scss', 'less', 'html', 'htm', 'xml', 'svg',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'lua', 'sh', 'bash', 'zsh',
  'yml', 'yaml', 'toml', 'ini', 'env', 'sql', 'graphql', 'vue', 'svelte', 'dart', 'r', 'log', 'gitignore', 'dockerfile',
]

registerCardCore(fileCardCore({ kind: 'code', label: 'Code', idPrefix: 'cd', width: 720, cardH: 560, files: { extensions: CODE_EXTENSIONS } }))
registerCardCore(fileCardCore({ kind: 'pdf', label: 'PDF', idPrefix: 'pd', width: 720, cardH: 860, files: { extensions: ['pdf'], binary: true, readOnly: true } }))
registerCardCore(fileCardCore({ kind: 'sheet', label: 'Sheet', idPrefix: 'sh', width: 900, cardH: 560, files: { extensions: ['xlsx', 'csv'], binary: true, newExtension: 'xlsx', lockable: true } }))
registerCardCore(fileCardCore({ kind: 'docx', label: 'Word document', idPrefix: 'dx', width: 860, cardH: 900, files: { extensions: ['docx'], binary: true, lockable: true } }))
registerCardCore(fileCardCore({ kind: 'slides', label: 'Slides', idPrefix: 'sl', width: 860, cardH: 560, files: { extensions: ['pptx'], binary: true, readOnly: true, lockable: true } }))

registerCardCore(fileCardCore({ kind: 'audio', label: 'Audio', idPrefix: 'au', width: 480, files: { extensions: AUDIO_EXTENSIONS, binary: true, readOnly: true } }))
// The generic file view: anything no other viewer opens (name, size, "Open in default app").
registerCardCore(fileCardCore({ kind: 'file', label: 'File', idPrefix: 'f', width: 460, files: { extensions: [], binary: true, readOnly: true } }))
