// Drops into a Markdown doc: reply text, code and pictures go in where you let go (after the block under the pointer),
// an image card moves into the doc (the card leaves the board; its file stays), and pictures from Finder go in too.
// Picture links are written relative to the doc's own folder. Plain-text (.txt) docs take text and code only.
import type { Editor } from '@tiptap/react'
import { escapeHtml, markdownToHtml } from '../core/html'
import { dirName, FILES_DIR, isAbsolutePath, resolveFilePath, toStoredPath } from '../core/files'
import { markdownImages, relativeLink, rewriteMarkdownImages } from '../core/images'
import type { Card } from '../core/model'
import { cardKind } from '../core/model'
import { boardStore } from './bridge'
import { selectDropTarget } from './drop-targets'
import type { DropPayload, DropTarget } from './drop-targets'
import type { FrameActions } from './frames'

type DocDropOpts = {
  card: Card
  projectId: string
  codebasePath: string | undefined
  /** The doc's file (absolute), or undefined for a doc whose text is still in board.json (saved to .codeboard/files). */
  docAbs: string | undefined
  format: 'markdown' | 'text' | 'html'
  /** The editor shows the file and has no unsaved conflict with it. */
  ready: boolean
  editor(): Editor | null
  actions: FrameActions
}

const isImageType = (t: string) => t.startsWith('image/')
const escapeAttr = (s: string) => escapeHtml(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;')

/** Where a picture lives, as a link from the doc (relative to its folder), or undefined if it can't be placed. */
async function linkFor(o: DocDropOpts, src: string): Promise<string | undefined> {
  if (/^https?:\/\//i.test(src)) return src
  const r = await boardStore.resolveImageSrc(o.projectId, src).catch(() => undefined)
  if (!r) return undefined
  if ('url' in r) return r.url
  const storedDoc = o.docAbs ? toStoredPath(o.codebasePath, o.docAbs) : undefined
  if (storedDoc && isAbsolutePath(storedDoc) && o.codebasePath) {
    return encodeURI(resolveFilePath(o.codebasePath, r.file)).replace(/\(/g, '%28').replace(/\)/g, '%29')
  }
  const docDir = storedDoc ? dirName(storedDoc) : FILES_DIR
  return relativeLink(docDir, r.file)
}

/** Reply Markdown with its pictures copied into the project if needed and linked from the doc's folder. */
async function withDocLinks(o: DocDropOpts, md: string): Promise<string> {
  const imgs = markdownImages(md)
  if (!imgs.length) return md
  const links = new Map<string, string>()
  await Promise.all(imgs.map(async (i) => links.set(i.src, (await linkFor(o, i.src)) ?? i.src)))
  return rewriteMarkdownImages(md, (img) => links.get(img.src))
}

/** Put HTML into the doc after the top-level block under the point (or at the end). */
function insertAtPoint(ed: Editor, point: { x: number; y: number }, html: string, cardId: string): boolean {
  if (ed.isDestroyed || !html) return false
  const size = ed.state.doc.content.size
  const hit = ed.view.posAtCoords({ left: point.x, top: point.y })
  let at = size
  if (hit) {
    const pos = Math.max(0, Math.min(hit.pos, size))
    const $pos = ed.state.doc.resolve(pos)
    at = $pos.depth > 0 ? $pos.after(1) : pos
  }
  ed.chain().insertContentAt(at, html).run()
  selectDropTarget(cardId)
  return true
}

const textHtml = (text: string) =>
  text
    .split('\n')
    .map((l) => `<p>${escapeHtml(l)}</p>`)
    .join('')

export function docDropTarget(o: DocDropOpts): DropTarget {
  const takesPictures = o.format !== 'text'
  return {
    accepts(p: DropPayload) {
      if (!o.ready || !o.editor()) return null
      if (p.kind === 'content') {
        if (p.content.type === 'image' && !takesPictures) return null
        return `Insert into ${o.card.title}`
      }
      if (p.kind === 'card') return takesPictures && cardKind(p.card) === 'image' && o.actions.takeImageCard ? `Move into ${o.card.title}` : null
      if (p.kind === 'files') return takesPictures && p.mimeTypes.length > 0 && p.mimeTypes.every(isImageType) ? `Insert into ${o.card.title}` : null
      return null
    },
    async drop(p: DropPayload, point) {
      const ed = o.editor()
      if (!ed || ed.isDestroyed) return
      if (p.kind === 'content') {
        const c = p.content
        if (o.format === 'text') {
          insertAtPoint(ed, point, textHtml(c.type === 'code' ? c.code : c.markdown), o.card.id)
          return
        }
        insertAtPoint(ed, point, markdownToHtml(await withDocLinks(o, c.markdown)), o.card.id)
        return
      }
      if (p.kind === 'card') {
        // The image card moves into the doc: its marks are flattened into a copy first, then the card leaves the board.
        await o.actions.takeImageCard?.(p.card.id, async (img) => {
          const link = img.url ?? (img.file ? await linkFor(o, img.file) : undefined)
          if (!link || ed.isDestroyed) return false
          return insertAtPoint(ed, point, `<p><img src="${escapeAttr(link)}" alt="${escapeAttr(img.alt)}"></p>`, o.card.id)
        })
        return
      }
      if (p.kind === 'files') {
        const paths = (p.paths ?? []).filter(Boolean)
        const parts: string[] = []
        for (const path of paths) {
          const link = await linkFor(o, path)
          if (link) parts.push(`<p><img src="${escapeAttr(link)}" alt="${escapeAttr(path.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') ?? '')}"></p>`)
        }
        if (parts.length) insertAtPoint(ed, point, parts.join(''), o.card.id)
      }
    },
  }
}
