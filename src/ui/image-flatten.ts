// Flattening an image card's marks into a PNG. The picture's bytes come from main (a blob: URL never taints the
// canvas), the marks are painted at the picture's natural size with the board's own drawing code, and the result is a
// new file: the original is never written.
import { cardFileOf, cardAbsPath, dirName, extOf, titleFromPath } from '../core/files'
import { flattenShapes, arrowHeadSize, annotationsOf } from '../core/images'
import type { Card } from '../core/model'
import { boardStore, cardFiles } from './bridge'
import { paintShapes } from './drawing-export'

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif',
}

/** Is this an image Codeboard can read from disk (not a web image, which is never downloaded again)? */
export function isLocalImage(card: Card): boolean {
  return Boolean(cardFileOf(card) || (card.asset && !/^(?:https?:|data:)/i.test(card.asset)))
}

/** The image card's file on disk: its file, or for older cards its file in the board's assets. */
export async function imageFileOf(card: Card, projectId: string, codebasePath: string | undefined): Promise<string | undefined> {
  const abs = cardAbsPath(card, codebasePath)
  if (abs) return abs
  if (card.asset && isLocalImage(card)) return boardStore.assetAbsPath(projectId, card.asset)
  return undefined
}

/** Absolute path of the board's assets folder (.codeboard/assets/ for projects with a folder). */
export async function assetsDirOf(projectId: string): Promise<string> {
  return dirName(await boardStore.assetAbsPath(projectId, 'placeholder.png'))
}

export async function readImageBlob(absPath: string): Promise<Blob> {
  const r = await cardFiles.read(absPath, true)
  if (!r.exists || !r.base64) throw new Error(`Image not found: ${absPath}`)
  const bin = atob(r.base64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type: MIME[extOf(absPath)] ?? 'application/octet-stream' })
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

/** The picture with the card's marks painted on, as PNG bytes (base64), at the picture's natural size. */
export async function flattenToPng(picture: Blob, card: Card): Promise<string> {
  const bmp = await createImageBitmap(picture)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bmp.width
    canvas.height = bmp.height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas is unavailable')
    ctx.drawImage(bmp, 0, 0)
    paintShapes(ctx, flattenShapes(card, bmp.width, bmp.height), (s) => arrowHeadSize(s.strokeWidth))
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!blob) throw new Error('Could not encode the PNG')
    return blobToBase64(blob)
  } finally {
    bmp.close()
  }
}

/** Write a flattened copy as a new file in the board's assets: "<name> marked.png" (or "… 2.png"); returns its path. */
export async function writeFlattened(projectId: string, card: Card, sourceAbs: string): Promise<string> {
  const png = await flattenToPng(await readImageBlob(sourceAbs), card)
  const created = await cardFiles.createFile({ dir: await assetsDirOf(projectId), stem: `${titleFromPath(sourceAbs)} marked`, ext: 'png', base64: png })
  return created.path
}

function hashOf(s: string): string {
  // FNV-1a: enough to name a cached copy after what it shows.
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/**
 * The marked copy sent to an agent with a message: a PNG in the board's assets named after the picture and its marks,
 * so sending the same marks again reuses it. Returns the asset's file name.
 */
export async function markedCopyForAgent(projectId: string, card: Card, sourceAbs: string): Promise<string> {
  const stat = await cardFiles.stat(sourceAbs)
  const key = hashOf(JSON.stringify([sourceAbs, stat.mtimeMs ?? 0, stat.size ?? 0, annotationsOf(card)]))
  const stem = `${titleFromPath(sourceAbs).replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'image'}-marked-${key}`
  const name = `${stem}.png`
  const dir = await assetsDirOf(projectId)
  const existing = await cardFiles.stat(`${dir}/${name}`)
  if (!existing.exists) {
    const png = await flattenToPng(await readImageBlob(sourceAbs), card)
    await cardFiles.createFile({ dir, stem, ext: 'png', base64: png })
  }
  return name
}
