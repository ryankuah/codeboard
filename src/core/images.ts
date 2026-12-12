// Images on the board: Markdown image references (dragging images out of a reply), the image card's own annotation
// layer (marks drawn on top of the picture, kept apart from the file), and the geometry that maps marks between the
// board and the picture. Pure helpers (no Node or DOM), shared by the renderer and unit tests.
import type { Board, Card, DrawingShape } from './model.ts'
import { cardKind } from './model.ts'
import { FILES_DIR, baseName, dirName, isAbsolutePath } from './files.ts'

/** Extensions an image card opens (SVG opens as code). */
export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif']

/** Where Codeboard keeps images it brings into the project (copies, flattened marks), relative to the project. */
export const ASSETS_DIR = '.codeboard/assets'

// ─── Markdown images ─────────────────────────────────────────────────────────

export type MarkdownImage = { alt: string; src: string; title?: string; raw: string; index: number }

// ![alt](src "title"), ![alt](<src with spaces>), and <img src="…" alt="…">.
const MD_IMAGE = /!\[((?:\\.|[^\]\\])*)\]\(\s*(<[^>\n]*>|[^\s)]+)(?:\s+"((?:\\.|[^"\\])*)")?\s*\)/g
const HTML_IMAGE = /<img\b[^>]*>/gi
const attrOf = (tag: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(tag)

function unescapeMd(s: string): string {
  return s.replace(/\\(.)/g, '$1')
}

/** Every image in a Markdown text, in order. */
export function markdownImages(md: string): MarkdownImage[] {
  const out: MarkdownImage[] = []
  for (const m of md.matchAll(MD_IMAGE)) {
    const rawSrc = m[2].startsWith('<') ? m[2].slice(1, -1) : m[2]
    out.push({ alt: unescapeMd(m[1]), src: rawSrc.trim(), ...(m[3] ? { title: unescapeMd(m[3]) } : {}), raw: m[0], index: m.index ?? 0 })
  }
  for (const m of md.matchAll(HTML_IMAGE)) {
    const src = attrOf(m[0], 'src')
    if (!src) continue
    const alt = attrOf(m[0], 'alt')
    out.push({ alt: alt ? (alt[2] ?? alt[3] ?? '') : '', src: (src[2] ?? src[3] ?? '').trim(), raw: m[0], index: m.index ?? 0 })
  }
  return out.sort((a, b) => a.index - b.index)
}

/** The image when the text is nothing but one image (an image block picked on its own). */
export function soleImage(md: string): MarkdownImage | undefined {
  const imgs = markdownImages(md)
  if (imgs.length !== 1) return undefined
  const rest = md.replace(imgs[0].raw, '').replace(/<\/?p>/gi, '').trim()
  return rest ? undefined : imgs[0]
}

/** Replace each image's link with `map(img)`; images it returns undefined for stay as they are. */
export function rewriteMarkdownImages(md: string, map: (img: MarkdownImage) => string | undefined): string {
  let out = ''
  let at = 0
  for (const img of markdownImages(md)) {
    const next = map(img)
    out += md.slice(at, img.index)
    if (next === undefined) out += img.raw
    else {
      const alt = img.alt.replace(/([\\\[\]])/g, '\\$1')
      const title = img.title ? ` "${img.title.replace(/(["\\])/g, '\\$1')}"` : ''
      out += `![${alt}](${next}${title})`
    }
    at = img.index + img.raw.length
  }
  return out + md.slice(at)
}

export type ImageSource =
  | { kind: 'remote'; url: string }
  | { kind: 'data'; dataUrl: string }
  /** A bare file name: an asset in .codeboard/assets/ (how replies show board images), else a file at the project root. */
  | { kind: 'name'; name: string }
  /** A path relative to the project folder, or an absolute path (file:// URLs included). */
  | { kind: 'path'; path: string }

export function classifyImageSrc(src: string): ImageSource {
  const s = src.trim()
  if (/^https?:\/\//i.test(s)) return { kind: 'remote', url: s }
  if (/^data:image\//i.test(s)) return { kind: 'data', dataUrl: s }
  let p = s
  if (/^file:\/\//i.test(p)) p = p.replace(/^file:\/\/(localhost)?/i, '')
  try {
    p = decodeURI(p)
  } catch {
    // Not percent-encoded; use as written.
  }
  if (!/[\\/]/.test(p)) return { kind: 'name', name: p }
  return { kind: 'path', path: p.replace(/^\.\//, '') }
}

// ─── Relative links ──────────────────────────────────────────────────────────

function segments(p: string): string[] {
  return p.replace(/\\/g, '/').split('/').filter((s) => s && s !== '.')
}

/** Resolve `..` in a project-relative path; undefined when it climbs out of the project. */
function normalizeProjectPath(p: string): string | undefined {
  const out: string[] = []
  for (const s of segments(p)) {
    if (s === '..') {
      if (!out.length) return undefined
      out.pop()
    } else out.push(s)
  }
  return out.join('/')
}

/** A Markdown link from a file in `fromDir` to `toPath` (both project-relative), e.g. ../assets/shot.png. */
export function relativeLink(fromDir: string, toPath: string): string {
  const from = segments(fromDir)
  const to = segments(toPath)
  let i = 0
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++
  const rel = [...from.slice(i).map(() => '..'), ...to.slice(i)].join('/')
  return encodeURI(rel).replace(/\(/g, '%28').replace(/\)/g, '%29')
}

/** The project-relative path a relative link in a file in `fromDir` points at (undefined if it leaves the project). */
export function linkTarget(fromDir: string, link: string): string | undefined {
  let decoded = link
  try {
    decoded = decodeURI(link)
  } catch {
    // keep as written
  }
  return normalizeProjectPath(`${fromDir}/${decoded}`)
}

/** A project-relative path for an absolute path inside the project folder (undefined when it's outside). */
export function projectRelative(codebasePath: string | undefined, absPath: string): string | undefined {
  if (!codebasePath || !isAbsolutePath(absPath)) return undefined
  const root = codebasePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const p = absPath.replace(/\\/g, '/')
  if (!p.startsWith(root + '/')) return undefined
  return normalizeProjectPath(p.slice(root.length + 1))
}

/**
 * For showing an image in a document: the project-relative path that `src`, written in the file at `docAbs`, points
 * at. Undefined when it isn't a file in the project (a web or data URL, or somewhere else on disk).
 */
export function docImageTarget(codebasePath: string | undefined, docAbs: string | undefined, src: string): string | undefined {
  const raw = src.trim()
  if (!raw) return undefined
  if (/^[a-z][a-z0-9+.-]+:/i.test(raw) && !/^file:/i.test(raw)) return undefined
  const c = classifyImageSrc(raw)
  if (c.kind === 'remote' || c.kind === 'data') return undefined
  const p = c.kind === 'name' ? c.name : c.path
  if (!p) return undefined
  if (isAbsolutePath(p)) return projectRelative(codebasePath, p)
  if (!codebasePath || !docAbs) return undefined
  const docDir = dirName(docAbs).replace(/\\/g, '/').replace(/\/+$/, '')
  const root = codebasePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const dir = docDir === root ? '' : projectRelative(codebasePath, docDir)
  return dir === undefined ? undefined : normalizeProjectPath(`${dir}/${p}`)
}

/** Where a dragged-out image lives once it's in the project: a project-relative path, or a remote URL left as is. */
export type ResolvedImage = { file: string } | { url: string }

/**
 * The card a drag-out of reply Markdown becomes when it contains images (undefined when it has none it can use):
 *  - one image on its own → an image card showing that file (or remote URL);
 *  - text with images → one Markdown doc whose image links point at the files, relative to where new docs are saved.
 */
export function planImageDrop(
  md: string,
  resolved: Map<string, ResolvedImage>,
): { kind: 'image'; title: string; file?: string; url?: string } | { kind: 'doc'; markdown: string } | undefined {
  const imgs = markdownImages(md)
  if (!imgs.length || !imgs.some((i) => resolved.has(i.src))) return undefined
  const sole = soleImage(md)
  if (sole) {
    const r = resolved.get(sole.src)
    if (!r) return undefined
    const title = sole.alt.trim() || titleOfImage('file' in r ? r.file : r.url)
    return 'file' in r ? { kind: 'image', title, file: r.file } : { kind: 'image', title, url: r.url }
  }
  const markdown = rewriteMarkdownImages(md, (img) => {
    const r = resolved.get(img.src)
    if (!r) return undefined
    return 'file' in r ? relativeLink(FILES_DIR, r.file) : r.url
  })
  return { kind: 'doc', markdown }
}

function titleOfImage(p: string): string {
  const base = baseName(p.split(/[?#]/)[0])
  const i = base.lastIndexOf('.')
  return (i > 0 ? base.slice(0, i) : base) || 'Image'
}

// ─── Annotation layer ────────────────────────────────────────────────────────
//
// Marks drawn on an image card belong to the card: they're stored in `props.annotations` in image space — x and y as
// fractions (0–1) of the picture's width and height, stroke widths and font sizes as fractions of its width — so they
// move, scale, hide and archive with the card, and the image file itself is never touched.

export type Rect = { x: number; y: number; w: number; h: number }
export type ShapeDraft = Omit<DrawingShape, 'id' | 'createdAt'>
type ImageProps = { file?: string; annotations?: DrawingShape[]; annotationsHidden?: boolean }

export function annotationsOf(card: Card | undefined): DrawingShape[] {
  const a = (card?.props as ImageProps | undefined)?.annotations
  return Array.isArray(a) ? a : []
}

export function annotationsHidden(card: Card | undefined): boolean {
  return Boolean((card?.props as ImageProps | undefined)?.annotationsHidden)
}

/** Marks that should show (and go to agents): there are some and they aren't hidden. */
export function hasVisibleAnnotations(card: Card | undefined): boolean {
  return annotationsOf(card).length > 0 && !annotationsHidden(card)
}

const round = (n: number) => Math.round(n * 1e5) / 1e5

/** Map a shape's anchor and points; widths, heights and sizes are mapped by the callers. */
function mapPoints<T extends ShapeDraft>(s: T, x: (v: number) => number, y: (v: number) => number): T {
  return { ...s, x: x(s.x), y: y(s.y), ...(s.points ? { points: s.points.map((p) => ({ x: x(p.x), y: y(p.y) })) } : {}) }
}

/** A shape drawn in board coordinates over the picture at `image` (its box on the board) → image space. */
export function toImageSpace<T extends ShapeDraft>(s: T, image: Rect): T {
  const fx = (v: number) => round((v - image.x) / image.w)
  const fy = (v: number) => round((v - image.y) / image.h)
  const out = mapPoints(s, fx, fy)
  return {
    ...out,
    ...(s.w !== undefined ? { w: round(s.w / image.w) } : {}),
    ...(s.h !== undefined ? { h: round(s.h / image.h) } : {}),
    strokeWidth: round(s.strokeWidth / image.w),
    ...(s.fontSize !== undefined ? { fontSize: round(s.fontSize / image.w) } : {}),
  }
}

/** A mark in image space → coordinates for the picture drawn at `image` (board box, or 0,0,naturalW,naturalH pixels). */
export function fromImageSpace<T extends ShapeDraft>(s: T, image: Rect): T {
  const r = (n: number) => Math.round(n * 1000) / 1000
  const px = (v: number) => r(image.x + v * image.w)
  const py = (v: number) => r(image.y + v * image.h)
  const out = mapPoints(s, px, py)
  return {
    ...out,
    ...(s.w !== undefined ? { w: r(s.w * image.w) } : {}),
    ...(s.h !== undefined ? { h: r(s.h * image.h) } : {}),
    strokeWidth: r(s.strokeWidth * image.w),
    ...(s.fontSize !== undefined ? { fontSize: r(s.fontSize * image.w) } : {}),
  }
}

/** Arrow heads on marks grow with the line, so they look the same on the card and in the flattened picture. */
export function arrowHeadSize(strokeWidth: number): number {
  return strokeWidth * 3
}

/** The marks in pixel space for flattening onto the picture at its natural size. */
export function flattenShapes(card: Card | undefined, naturalW: number, naturalH: number): DrawingShape[] {
  return annotationsOf(card).map((a) => fromImageSpace(a, { x: 0, y: 0, w: naturalW, h: naturalH }))
}

function patchImageProps(b: Board, cardId: string, fn: (p: ImageProps) => ImageProps, now: number): Board {
  let changed = false
  const cards = b.cards.map((c) => {
    if (c.id !== cardId || cardKind(c) !== 'image') return c
    changed = true
    return { ...c, props: fn({ ...((c.props ?? {}) as ImageProps) }) as Record<string, unknown>, updatedAt: now }
  })
  return changed ? { ...b, cards, updatedAt: now } : b
}

/** Add a mark (already in image space) to an image card; drawing on hidden marks shows them again. */
export function addAnnotation(b: Board, cardId: string, shape: DrawingShape, now = Date.now()): Board {
  return patchImageProps(b, cardId, (p) => ({ ...p, annotations: [...(p.annotations ?? []), shape], annotationsHidden: false }), now)
}

export function updateAnnotation(b: Board, cardId: string, id: string, patch: Partial<Omit<DrawingShape, 'id' | 'createdAt'>>, now = Date.now()): Board {
  return patchImageProps(b, cardId, (p) => ({ ...p, annotations: (p.annotations ?? []).map((a) => (a.id === id ? { ...a, ...patch } : a)) }), now)
}

export function removeAnnotations(b: Board, cardId: string, ids: string[], now = Date.now()): Board {
  if (!ids.length) return b
  const drop = new Set(ids)
  const cur = b.cards.find((c) => c.id === cardId && cardKind(c) === 'image')
  if (!cur || !annotationsOf(cur).some((a) => drop.has(a.id))) return b
  return patchImageProps(b, cardId, (p) => {
    const annotations = (p.annotations ?? []).filter((a) => !drop.has(a.id))
    const next: ImageProps = { ...p, annotations }
    if (!annotations.length) {
      delete next.annotations
      delete next.annotationsHidden
    }
    return next
  }, now)
}

export function setAnnotationsHidden(b: Board, cardId: string, hidden: boolean, now = Date.now()): Board {
  return patchImageProps(b, cardId, (p) => ({ ...p, annotationsHidden: hidden }), now)
}

/** After flattening into a new file: the card shows that file, and its marks (now part of the picture) are cleared. */
export function replaceImageWithFlattened(b: Board, cardId: string, file: string, now = Date.now()): Board {
  return patchImageProps(b, cardId, (p) => {
    const next: ImageProps = { ...p, file }
    delete next.annotations
    delete next.annotationsHidden
    return next
  }, now)
}
