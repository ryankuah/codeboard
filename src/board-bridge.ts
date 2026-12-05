// Typed IPC bridge to the Electron board store (saved in a separate test userData folder).
import type { Board, BoardSummary, CanvasProject } from './canvas-model'

type IpcReply<T = unknown> = { ok: boolean; value?: T; error?: string }
type RawBridge = { call: (op: string, args?: Record<string, unknown>) => Promise<IpcReply> }

const rawBoard = () => (globalThis as { board?: RawBridge }).board
const rawFiles = () => (globalThis as { files?: RawBridge }).files

async function callBoard<T>(op: string, args?: Record<string, unknown>): Promise<T> {
  const b = rawBoard()
  if (!b) throw new Error('Board storage is only available in the desktop app')
  const res = await b.call(op, args)
  if (!res.ok) throw new Error(res.error || `Board operation ${op} failed`)
  return res.value as T
}

export type BoardListResult = {
  userData: string
  boardsDir: string
  noSeed: boolean
  lifeCodebase?: string
  projects: CanvasProject[]
  boards: BoardSummary[]
}

export const boardStore = {
  available: () => Boolean(rawBoard()),
  list: () => callBoard<BoardListResult>('list'),
  saveProjects: (projects: CanvasProject[]) => callBoard<{ savedAt: number }>('saveProjects', { projects }),
  read: (id: string) => callBoard<Board | null>('read', { id }),
  save: (board: Board) => callBoard<{ dir: string; file: string; savedAt: number }>('save', { board }),
  delete: (id: string) => callBoard<boolean>('delete', { id }),
  reveal: (id?: string) => callBoard<{ path: string }>('reveal', id ? { id } : {}),
  pickCodebase: () => callBoard<string | null>('pickCodebase'),
  openFolder: (target: string) => callBoard<{ path: string }>('openFolder', { target }),
  pathExists: (target: string) => callBoard<boolean>('pathExists', { target }),
  attachAsset: (boardId: string, name: string, bytes: Uint8Array) =>
    callBoard<{ filename: string }>('attachAsset', { boardId, name, bytes }),
  proxyFetch: (req: { url: string; method?: string; headers?: Record<string, string>; body?: string }) =>
    callBoard<{ ok: boolean; status: number; statusText: string; headers: Record<string, string>; text: string }>(
      'proxyFetch',
      req,
    ),
}

export async function openExternalUrl(url: string): Promise<void> {
  const f = rawFiles()
  if (!f) {
    window.open(url, '_blank', 'noopener,noreferrer')
    return
  }
  await f.call('openLink', { url })
}
