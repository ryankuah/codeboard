// The file behind a file-backed card: load it, save edits (debounced, atomic in main), follow outside changes, and
// show the states a file can be in: missing (relink), changed on disk while you were editing (Reload / Keep mine),
// or locked because an agent's running turn is editing it.
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { FileWarning, FolderInput, Lock, RefreshCw } from 'lucide-react'
import { decideExternalChange, extOf } from '../core/files'
import { cardFiles } from './bridge'

export const SAVE_AFTER_MS = 500

export type FileDocStatus = 'loading' | 'ready' | 'missing' | 'error' | 'unavailable'

export type FileDocIO<T> = {
  /** Read the file: its content for the editor and the hash of the bytes on disk. `null` when it doesn't exist. */
  load(absPath: string): Promise<{ content: T; hash: string } | null>
  /** Write content; resolves the hash of what was written (main records it, so the watcher ignores our own save). */
  save(absPath: string, content: T): Promise<{ hash: string }>
}

// Binary files travel between main and the page as base64.
export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

export const textIO: FileDocIO<string> = {
  async load(p) {
    const r = await cardFiles.read(p)
    return r.exists ? { content: r.text ?? '', hash: r.hash } : null
  },
  async save(p, content) {
    return cardFiles.writeText(p, content)
  },
}

export const binaryIO: FileDocIO<string> = {
  async load(p) {
    const r = await cardFiles.read(p, true)
    return r.exists ? { content: r.base64 ?? '', hash: r.hash } : null
  },
  async save(p, content) {
    return cardFiles.writeBase64(p, content)
  },
}

export type FileDoc<T> = {
  status: FileDocStatus
  error: string
  /** What's on disk as far as the card knows: as loaded, then as last saved (an editor mounted again starts from it). */
  content: T | undefined
  /** Bumps whenever content was (re)loaded from disk, so editors know to replace what they show. */
  version: number
  dirty: boolean
  conflict: boolean
  /**
   * The editor's content changed: remember it and save shortly (unless locked, in conflict or missing). Heavy editors
   * pass a function that serializes on demand, so the card is dirty at once but only serializes when it saves.
   */
  change(content: T | (() => T | Promise<T>)): void
  /** Save pending edits now (e.g. when the card is deselected). */
  flush(): Promise<void>
  /** Throw away unsaved edits and show what's on disk. */
  reload(): Promise<void>
  /** Overwrite the disk with the unsaved edits. */
  keepMine(): Promise<void>
}

export function useFileDoc<T>(
  absPath: string | undefined,
  io: FileDocIO<T>,
  opts: { locked?: boolean; saveAfterMs?: number } = {},
): FileDoc<T> {
  const saveAfterMs = opts.saveAfterMs ?? SAVE_AFTER_MS
  const [status, setStatus] = useState<FileDocStatus>(absPath ? 'loading' : 'unavailable')
  const [error, setError] = useState('')
  const [content, setContent] = useState<T | undefined>(undefined)
  const [version, setVersion] = useState(0)
  const [dirty, setDirty] = useState(false)
  const [conflict, setConflict] = useState(false)
  const baseHash = useRef<string | undefined>(undefined)
  const pending = useRef<{ content: T | (() => T | Promise<T>) } | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const saving = useRef<Promise<void> | null>(null)
  // Counters, so a slow load can tell it was overtaken by a newer load or by an edit.
  const loads = useRef(0)
  const edits = useRef(0)
  const state = useRef({ dirty: false, conflict: false, missing: false, loading: false, locked: Boolean(opts.locked) })
  state.current.locked = Boolean(opts.locked)
  const ioRef = useRef(io)
  ioRef.current = io
  // Saves go to the path the card shows now: when its file is renamed or moved, edits still pending follow it there
  // instead of bringing back the old name.
  const pathRef = useRef(absPath)
  pathRef.current = absPath

  const markStatus = (s: FileDocStatus) => {
    state.current.missing = s === 'missing'
    setStatus(s)
  }
  const markDirty = (d: boolean) => {
    state.current.dirty = d
    setDirty(d)
  }
  const markConflict = (c: boolean) => {
    state.current.conflict = c
    setConflict(c)
  }

  /** Read the file and show it. `keepEdits`: an edit made while it was being read isn't thrown away (it's a conflict). */
  const loadFromDisk = useCallback(async (p: string, keepEdits = false) => {
    const load = ++loads.current
    const editsBefore = edits.current
    state.current.loading = true
    try {
      // Not while our own save is being written: the read could see the file from before it.
      while (saving.current) await saving.current
      const r = await ioRef.current.load(p)
      if (load !== loads.current) return
      if (!r) {
        markStatus('missing')
        return
      }
      if (keepEdits && edits.current !== editsBefore) {
        markConflict(true)
        markStatus('ready')
        return
      }
      baseHash.current = r.hash
      pending.current = null
      markDirty(false)
      markConflict(false)
      setContent(r.content)
      setVersion((v) => v + 1)
      markStatus('ready')
      setError('')
    } catch (e) {
      if (load !== loads.current) return
      markStatus('error')
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (load === loads.current) state.current.loading = false
    }
  }, [])

  const doSave = useCallback(async (force = false) => {
    window.clearTimeout(timer.current)
    // One save at a time: a call made meanwhile waits, then saves whatever is pending by then.
    while (saving.current) await saving.current
    const p = pathRef.current
    const next = pending.current
    if (!p || !next) return
    // Not over an outside change (being read, or in conflict), a missing file (that would bring back a file someone
    // deleted or moved) or a file an agent holds.
    const s = state.current
    if (!force && (s.locked || s.conflict || s.missing || s.loading)) return
    const load = loads.current
    const save = ioRef.current.save
    const run = (async () => {
      try {
        const content = typeof next.content === 'function' ? await (next.content as () => T | Promise<T>)() : next.content
        const r = await save(p, content)
        baseHash.current = r.hash
        setError('')
        if (load === loads.current) setContent(content)
        if (pending.current === next) {
          pending.current = null
          markDirty(false)
        }
      } catch (e) {
        setError(`Couldn't save: ${e instanceof Error ? e.message : String(e)}`)
      }
    })()
    saving.current = run
    await run
    if (saving.current === run) saving.current = null
  }, [])

  // Load and watch the file; follow outside changes.
  useEffect(() => {
    if (!absPath || !cardFiles.available()) {
      markStatus('unavailable')
      return
    }
    let alive = true
    markStatus('loading')
    void cardFiles.watch(absPath).catch(() => {})
    void loadFromDisk(absPath)
    const off = cardFiles.onEvent((ev) => {
      if (!alive || ev.path !== absPath) return
      if (ev.type === 'missing') {
        markStatus('missing')
        return
      }
      const decision = decideExternalChange({ diskHash: ev.hash, baseHash: baseHash.current, dirty: state.current.dirty })
      if (decision === 'reload') void loadFromDisk(absPath, true)
      else {
        if (decision === 'conflict') markConflict(true)
        if (ev.type === 'restored') markStatus('ready')
      }
    })
    return () => {
      alive = false
      off()
      void doSave()
      void cardFiles.unwatch(absPath).catch(() => {})
    }
  }, [absPath, loadFromDisk, doSave])

  const change = useCallback(
    (next: T | (() => T | Promise<T>)) => {
      edits.current++
      pending.current = { content: next }
      markDirty(true)
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => void doSave(), saveAfterMs)
    },
    [doSave, saveAfterMs],
  )

  return {
    status,
    error,
    content,
    version,
    dirty,
    conflict,
    change,
    flush: () => doSave(),
    reload: async () => {
      if (absPath) await loadFromDisk(absPath)
    },
    keepMine: async () => {
      markConflict(false)
      await doSave(true)
    },
  }
}

/** Banner over a file card for the states that need the user: missing, conflict, locked, save errors. */
export function FileDocBanner({
  doc,
  absPath,
  lockedBy,
  onRelink,
}: {
  doc: Pick<FileDoc<unknown>, 'status' | 'error' | 'conflict' | 'reload' | 'keepMine'>
  absPath?: string
  lockedBy?: string
  onRelink?(): void
}) {
  if (doc.status === 'missing') {
    return (
      <div className="file-banner warn" role="alert">
        <FileWarning size={14} />
        <span>
          File missing{absPath ? <code title={absPath}>{absPath.split('/').pop()}</code> : null}
        </span>
        {onRelink && (
          <button type="button" className="action secondary" onClick={onRelink}>
            <FolderInput size={12} /> Relink…
          </button>
        )}
      </div>
    )
  }
  if (doc.conflict) {
    return (
      <div className="file-banner warn" role="alert">
        <RefreshCw size={14} />
        <span>Changed on disk while you were editing.</span>
        <button type="button" className="action secondary" onClick={() => void doc.reload()}>
          Reload
        </button>
        <button type="button" className="action secondary" onClick={() => void doc.keepMine()}>
          Keep mine
        </button>
      </div>
    )
  }
  if (lockedBy) {
    return (
      <div className="file-banner info" role="status">
        <Lock size={13} />
        <span>Being edited by {lockedBy}</span>
      </div>
    )
  }
  if (doc.error) {
    return (
      <div className="file-banner error" role="alert">
        <FileWarning size={14} />
        <span>{doc.error}</span>
      </div>
    )
  }
  return null
}

/** The banner's input for viewers that only watch their file (PDF, slides, images) when it's missing. */
export const missingDoc = { status: 'missing' as const, error: '', conflict: false, reload: async () => {}, keepMine: async () => {} }

/** Pick a replacement for a missing file (same extension preferred). */
export async function pickRelinkPath(absPath: string | undefined): Promise<string | undefined> {
  const ext = absPath ? extOf(absPath) : ''
  const picked = await cardFiles.openDialog({ title: 'Relink file', extensions: ext ? [ext] : undefined, multi: false })
  return picked[0]
}

/**
 * Viewers that never write (PDF, slide previews): watch the file and bump `version` whenever it changes on disk, so
 * the viewer reloads. No content is read here; the viewer loads the file itself.
 */
export function useFileWatch(absPath: string | undefined): { status: FileDocStatus; version: number } {
  const [status, setStatus] = useState<FileDocStatus>(absPath ? 'loading' : 'unavailable')
  const [version, setVersion] = useState(0)
  useEffect(() => {
    if (!absPath || !cardFiles.available()) {
      setStatus('unavailable')
      return
    }
    let alive = true
    setStatus('loading')
    // Watching also lets the codeboard-file:// protocol serve this path.
    void cardFiles
      .watch(absPath)
      .catch(() => {})
      .then(() => cardFiles.stat(absPath))
      .then((st) => alive && setStatus(st.exists ? 'ready' : 'missing'))
      .catch(() => alive && setStatus('error'))
    const off = cardFiles.onEvent((ev) => {
      if (!alive || ev.path !== absPath) return
      if (ev.type === 'missing') setStatus('missing')
      else {
        setStatus('ready')
        setVersion((v) => v + 1)
      }
    })
    return () => {
      alive = false
      off()
      void cardFiles.unwatch(absPath).catch(() => {})
    }
  }, [absPath])
  return { status, version }
}
