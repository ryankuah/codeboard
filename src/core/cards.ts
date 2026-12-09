// Extensible registry of board card types (thread, doc, html, image, video, browser, terminal, and future plugins).
// Kept React-free so core model, runner, prompts, and Node unit tests can share one source of truth.
import { toDocHtml } from './html.ts'
import type { BrowserProps, Card, CardKind, Message, ThreadProps } from './model.ts'
import { devicePropsOf, terminalPropsOf, threadPropsOf } from './model.ts'
import { cardFileOf, fileKindFor } from './files.ts'
import type { CardFileSpec } from './files.ts'
import { IMAGE_EXTENSIONS } from './images.ts'
import { transcript } from './prompts.ts'
import type { PromptArtifact, PromptRef } from './prompts.ts'

export const DEFAULT_THREAD_W = 640
export const DEFAULT_DOC_W = 708
export const DEFAULT_HTML_W = 880
export const DEFAULT_MEDIA_W = 540
export const DEFAULT_BROWSER_W = 960
export const DEFAULT_BROWSER_MOBILE_W = 410
export const DEFAULT_TERMINAL_W = 640
export const DEFAULT_DEVTOOLS_W = 540
export const DEFAULT_DEVICE_W = 420

export type BrowserContextSnapshot = {
  url: string
  title?: string
  text?: string
  consoleErrors?: string[]
  networkErrors?: string[]
  screenshotAsset?: string
  screenshotAbsPath?: string
}

export type TerminalContextSnapshot = {
  cwd?: string
  running: boolean
  command?: string
  exitCode?: number | null
  output: string
}

export type CardContextHost = {
  readElementContext?(projectId: string, elementId: string): Promise<{ html?: string; state?: unknown; absPath?: string }>
  assetAbsPath?(projectId: string, name: string): Promise<string | undefined>
  captureBrowserContext?(projectId: string, cardId: string): Promise<BrowserContextSnapshot | undefined>
  readTerminalContext?(cardId: string): Promise<TerminalContextSnapshot | undefined>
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
  /** Build prompt context when a thread is nested under this card (parentId). */
  resolveAttachedContext(host: CardContextHost, projectId: string, card: Card): Promise<PromptArtifact>
  /** Build prompt context when this card is referenced by a thread (sidebar ref or message ref). */
  resolveRefContext(host: CardContextHost, projectId: string, card: Card): Promise<PromptRef>
  /** Format the attached parent card section inside a prompt. */
  formatAttachedPrompt(card: PromptArtifact): string[]
  /** Optional extra lines appended inside a <<<REFERENCES>>> item block. */
  formatRefExtras?(ref: PromptRef): string[]
}

const registry = new Map<string, CardCoreSpec>()

export function registerCardCore(spec: CardCoreSpec): void {
  registry.set(spec.kind, spec)
}

export function getCardCore(kind: string | undefined): CardCoreSpec {
  return (kind ? registry.get(kind) : undefined) ?? registry.get('doc')!
}

export function listCardCores(): CardCoreSpec[] {
  return [...registry.values()]
}

/** The card kind that opens a file, chosen by its extension through the registry. */
export function cardKindForFile(filePath: string): CardKind | undefined {
  return fileKindFor(listCardCores(), filePath)
}

/** Every extension some card kind can open (for the Open file… dialog filter). */
export function openableExtensions(): string[] {
  return [...new Set(listCardCores().flatMap((s) => s.files?.extensions ?? []))]
}

/** Normalize a user-typed browser URL (localhost defaults to http://, public hosts to https://). */
export function normalizeBrowserUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return 'http://localhost:3000'
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(trimmed)) {
    return `http://${trimmed}`
  }
  if (/^:\d+(\/|$)/.test(trimmed)) {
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

function settledMessages(messages: Message[]): Message[] {
  const out: Message[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'user' && messages[i + 1]?.role === 'agent' && messages[i + 1].status) continue
    if (m.role === 'agent' && m.status) continue
    out.push(m)
  }
  return out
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
    const nextProps: ThreadProps = {
      ...tp,
      messages,
    }
    return { ...c, body: '', props: nextProps as unknown as Record<string, unknown> }
  },
  prepareCreate(spec) {
    const tp = (spec.props ?? {}) as Partial<ThreadProps>
    const nextProps: ThreadProps = {
      messages: Array.isArray(tp.messages) ? tp.messages : [],
      ...(tp.agentThread ? { agentThread: tp.agentThread } : {}),
      ...(tp.agentSession ? { agentSession: tp.agentSession } : {}),
      ...(tp.agentProvider ? { agentProvider: tp.agentProvider } : {}),
      ...(tp.forkOf ? { forkOf: tp.forkOf } : {}),
      ...(tp.context ? { context: tp.context } : {}),
    }
    return { body: '', props: nextProps as unknown as Record<string, unknown> }
  },
  async resolveAttachedContext(_host, _projectId, c) {
    const tp = threadPropsOf(c)
    return { kind: 'thread', title: c.title, body: transcript(settledMessages(tp.messages)) }
  },
  async resolveRefContext(_host, _projectId, c) {
    const tp = threadPropsOf(c)
    return { kind: 'card', cardKind: 'thread', artifactKind: 'thread', title: c.title, content: transcript(settledMessages(tp.messages)) }
  },
  formatAttachedPrompt(a) {
    if (!a.body) return []
    return [
      `This thread is attached to the parent thread "${a.title}":`,
      '<<<PARENT_THREAD>>>',
      a.body,
      '<<<END_PARENT_THREAD>>>',
      '',
    ]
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
  async resolveAttachedContext(_host, _projectId, c) {
    return { kind: 'doc', title: c.title, body: c.body }
  },
  async resolveRefContext(_host, _projectId, c) {
    return { kind: 'card', cardKind: 'doc', artifactKind: 'doc', title: c.title, content: c.body }
  },
  formatAttachedPrompt(a) {
    return [
      `The document "${a.title}" now reads (as HTML):`,
      '<<<DOCUMENT>>>',
      a.body || '',
      '<<<END_DOCUMENT>>>',
      'If the message asks to change it, reply with the whole updated document between',
      `<<<ARTIFACT: ${a.title}>>> and <<<END_ARTIFACT>>>, as HTML that keeps its existing formatting,`,
      'with a sentence outside it on what changed.',
      '',
    ]
  },
  formatRefExtras(ref) {
    return [
      `Editable document: if the user asks to edit "${ref.title}", reply with the full updated HTML between <<<ARTIFACT: ${ref.title}>>> and <<<END_ARTIFACT>>>.`,
    ]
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
  async resolveAttachedContext(host, projectId, c) {
    const disk: { html?: string; state?: unknown; absPath?: string } =
      (await host.readElementContext?.(projectId, c.id).catch(() => ({}))) ?? {}
    return {
      kind: 'html',
      title: c.title,
      body: disk.html ?? c.body,
      filePath: disk.absPath ?? c.htmlFile,
      state: disk.state,
      liveContext: c.liveContext,
    }
  },
  async resolveRefContext(host, projectId, c) {
    const disk: { html?: string; state?: unknown; absPath?: string } =
      (await host.readElementContext?.(projectId, c.id).catch(() => ({}))) ?? {}
    return {
      kind: 'card',
      cardKind: 'html',
      artifactKind: 'html',
      title: c.title,
      filePath: disk.absPath ?? c.htmlFile,
      content: disk.html ?? c.body,
      state: disk.state,
      liveContext: c.liveContext,
    }
  },
  formatAttachedPrompt(a) {
    const lines = [
      `The HTML element "${a.title}"${a.filePath ? ` (${a.filePath})` : ''} currently has this source:`,
      '<<<HTML_ELEMENT_SOURCE>>>',
      a.body || '',
      '<<<END_HTML_ELEMENT_SOURCE>>>',
    ]
    if (a.liveContext) lines.push(`Live context: ${a.liveContext}`)
    if (a.state !== undefined && a.state !== null) {
      try {
        const raw = JSON.stringify(a.state, null, 2)
        lines.push('Persisted state:', raw.length > 4000 ? raw.slice(0, 4000) + '\n…(truncated)' : raw)
      } catch {
        /* ignore */
      }
    }
    lines.push(
      'If the message asks to change it, reply with the complete updated HTML between',
      `<<<HTML_ELEMENT: ${a.title}>>> and <<<END_HTML_ELEMENT>>>, with a sentence outside it on what changed.`,
      '',
    )
    return lines
  },
  formatRefExtras(ref) {
    return [
      `Editable HTML element: if the user asks to edit "${ref.title}", reply with the complete updated HTML between <<<HTML_ELEMENT: ${ref.title}>>> and <<<END_HTML_ELEMENT>>>.`,
    ]
  },
})

// Image cards are views of an image file (props.file) like other file cards; older ones and videos keep a file name
// in .codeboard/assets/ (asset). Marks drawn on an image live in its props (see images.ts), never in the file.
function registerMediaCard(kind: 'image' | 'video', label: string) {
  const fileOf = async (host: CardContextHost, projectId: string, c: Card) =>
    cardFileOf(c) ?? (c.asset ? ((await host.assetAbsPath?.(projectId, c.asset).catch(() => undefined)) ?? c.asset) : undefined)
  registerCardCore({
    kind,
    label,
    idPrefix: 'm',
    defaultWidth: DEFAULT_MEDIA_W,
    defaultChildWidth: 440,
    deleteLabel: 'Delete media…',
    ...(kind === 'image' ? { files: { extensions: IMAGE_EXTENSIONS, binary: true } } : {}),
    prepareCreate(spec) {
      return { body: spec.body ?? '', ...(spec.asset ? { asset: spec.asset } : {}), ...(spec.props ? { props: spec.props } : {}) }
    },
    async resolveAttachedContext(host, projectId, c) {
      return { kind, title: c.title, filePath: await fileOf(host, projectId, c) }
    },
    async resolveRefContext(host, projectId, c) {
      return { kind: 'card', cardKind: kind, artifactKind: kind, title: c.title, filePath: await fileOf(host, projectId, c) }
    },
    formatAttachedPrompt(a) {
      return [
        `This thread is attached to the ${kind} "${a.title}"${a.filePath ? ` at ${a.filePath}` : ''}.`,
        a.filePath ? 'Inspect the file if needed.' : '',
        '',
      ]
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
  async resolveAttachedContext(host, projectId, c) {
    const bp = browserPropsOf(c)
    const snap = await host.captureBrowserContext?.(projectId, c.id).catch(() => undefined)
    return {
      kind: 'browser',
      title: snap?.title || c.title,
      url: snap?.url || bp.url,
      filePath: snap?.screenshotAbsPath,
      body: snap?.text,
      consoleErrors: snap?.consoleErrors,
      networkErrors: snap?.networkErrors,
    }
  },
  async resolveRefContext(host, projectId, c) {
    const bp = browserPropsOf(c)
    const snap = await host.captureBrowserContext?.(projectId, c.id).catch(() => undefined)
    return {
      kind: 'card',
      cardKind: 'browser',
      artifactKind: 'browser',
      title: snap?.title || c.title,
      url: snap?.url || bp.url,
      filePath: snap?.screenshotAbsPath,
      content: snap?.text,
      consoleErrors: snap?.consoleErrors,
      networkErrors: snap?.networkErrors,
    }
  },
  formatAttachedPrompt(a) {
    const lines = [`This thread is attached to the live browser card "${a.title}" showing ${a.url || '(no URL)'}.`]
    if (a.filePath) lines.push(`Latest screenshot: ${a.filePath} (inspect this image to see the current page).`)
    if (a.consoleErrors?.length) {
      lines.push('Recent browser console errors/warnings:', ...a.consoleErrors.slice(-15).map((e) => `- ${e}`))
    }
    if (a.networkErrors?.length) {
      lines.push('Recent failed network requests:', ...a.networkErrors.slice(-10).map((e) => `- ${e}`))
    }
    if (a.body) {
      const trimmed = a.body.length > 5000 ? a.body.slice(0, 5000) + '\n…(truncated)' : a.body
      lines.push('Visible page text:', '<<<PAGE_TEXT>>>', trimmed, '<<<END_PAGE_TEXT>>>')
    }
    lines.push('')
    return lines
  },
  formatRefExtras(ref) {
    const lines: string[] = []
    if (ref.url) lines.push(`URL: ${ref.url}`)
    if (ref.consoleErrors?.length) {
      lines.push('Console errors/warnings:\n' + ref.consoleErrors.slice(-15).map((e) => `- ${e}`).join('\n'))
    }
    if (ref.networkErrors?.length) {
      lines.push('Failed network requests:\n' + ref.networkErrors.slice(-10).map((e) => `- ${e}`).join('\n'))
    }
    return lines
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
    const props = terminalPropsOf(c)
    return { ...c, body: '', props: { ...(c.props ?? {}), ...props } }
  },
  prepareCreate(spec) {
    const p = (spec.props ?? {}) as { cwd?: string; command?: string }
    return {
      body: '',
      props: {
        ...(typeof p.cwd === 'string' && p.cwd.trim() ? { cwd: p.cwd.trim() } : {}),
        ...(typeof p.command === 'string' && p.command.trim() ? { command: p.command.trim() } : {}),
      },
    }
  },
  async resolveAttachedContext(host, _projectId, c) {
    const tp = terminalPropsOf(c)
    const snap = await host.readTerminalContext?.(c.id).catch(() => undefined)
    const tail = snap?.output ? snap.output.slice(-6000) : ''
    return {
      kind: 'terminal',
      title: c.title,
      filePath: snap?.cwd || tp.cwd,
      body: tail,
      liveContext: snap ? `${snap.running ? 'running' : 'idle'}${snap.command ? ` (${snap.command})` : ''}${snap.exitCode != null ? ` exit=${snap.exitCode}` : ''}` : undefined,
    }
  },
  async resolveRefContext(host, _projectId, c) {
    const tp = terminalPropsOf(c)
    const snap = await host.readTerminalContext?.(c.id).catch(() => undefined)
    const tail = snap?.output ? snap.output.slice(-6000) : ''
    return {
      kind: 'card',
      cardKind: 'terminal',
      artifactKind: 'terminal',
      title: c.title,
      filePath: snap?.cwd || tp.cwd,
      content: tail,
      liveContext: snap ? `${snap.running ? 'running' : 'idle'}${snap.command ? ` (${snap.command})` : ''}${snap.exitCode != null ? ` exit=${snap.exitCode}` : ''}` : undefined,
    }
  },
  formatAttachedPrompt(a) {
    const lines = [`This thread is attached to the terminal "${a.title}"${a.filePath ? ` (${a.filePath})` : ''}.`]
    if (a.liveContext) lines.push(`Status: ${a.liveContext}`)
    if (a.body) lines.push('Recent terminal output:', '<<<TERMINAL_OUTPUT>>>', a.body, '<<<END_TERMINAL_OUTPUT>>>')
    lines.push('')
    return lines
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
  async resolveAttachedContext(_host, _projectId, c) {
    return { kind: 'devtools', title: c.title }
  },
  async resolveRefContext(_host, _projectId, c) {
    return { kind: 'card', cardKind: 'devtools', artifactKind: 'devtools', title: c.title }
  },
  formatAttachedPrompt() {
    return []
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
  async resolveAttachedContext(_host, _projectId, c) {
    return { kind: 'device', title: c.title }
  },
  async resolveRefContext(_host, _projectId, c) {
    const p = devicePropsOf(c)
    const content = p.deviceId ? `${p.deviceName ?? 'Device'} (${p.platform}, id ${p.deviceId})` : 'No device chosen yet.'
    return { kind: 'card', cardKind: 'device', artifactKind: 'device', title: c.title, content }
  },
  formatAttachedPrompt() {
    return []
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
    async resolveAttachedContext(_host, _projectId, c) {
      return { kind: spec.kind, title: c.title }
    },
    async resolveRefContext(_host, _projectId, c) {
      return { kind: 'card', cardKind: spec.kind, artifactKind: spec.kind, title: c.title }
    },
    formatAttachedPrompt() {
      return []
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
