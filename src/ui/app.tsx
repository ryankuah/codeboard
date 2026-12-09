// App shell: the project sidebar (unified card tree + archive), the infinite board, settings, menus and dialogs.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { FolderPlus, Loader2, PanelLeft, Plus, Scan, Settings, X } from 'lucide-react'
import {
  addCard,
  addDrawing,
  addThread,
  archiveCards,
  attachCard,
  convertForkToDoc,
  createCardFromChatDrop,
  makeMainCard,
  forkThread,
  moveCard,
  moveDrawings,
  patchCard,
  promoteCard,
  removeCard,
  removeDrawings,
  renameCard,
  resizeCard,
  restoreCard,
  selectCardChild,
  toggleCardSidebar,
  undoDrawing,
  updateDrawing,
} from '../core/board'
import { browserTitleFromUrl, cardKindForFile, getCardCore, normalizeBrowserUrl, openableExtensions } from '../core/cards'
import {
  baseName,
  cardAbsPath,
  cardFileOf,
  FILES_DIR,
  findCardForFile,
  renamedFilePath,
  resolveFilePath,
  titleFromPath,
  toStoredPath,
} from '../core/files'
import {
  addAnnotation,
  classifyImageSrc,
  hasVisibleAnnotations,
  markdownImages,
  projectRelative,
  removeAnnotations,
  replaceImageWithFlattened,
  updateAnnotation,
} from '../core/images'
import type { ResolvedImage } from '../core/images'
import { activeConnectionOf, reconcileConnections, savedConnections } from '../core/connections'
import type { Connection, ProviderStatus, ThinkingLevel } from '../core/connections'
import type { Board, Card, CardKind, MessageRef, Project } from '../core/model'
import {
  ancestorsOf,
  cardKind,
  cardNodeWidth,
  cardOf,
  childrenOf,
  freeSpotNear,
  isRunning,
  isThreadCard,
  NODE_BROWSER_MOBILE_W,
  NODE_BROWSER_W,
  NODE_H,
  NODE_MEDIA_W,
  NODE_TERMINAL_W,
  NODE_THREAD_W,
  rootCards,
  rootOfCard,
  ROW_GAP,
  threadPropsOf,
} from '../core/model'
import { Runner } from '../core/runner'
import { listenForBoardTools } from './board-mcp'
import { agentBridge, boardStore, browserBridge, cardFiles, terminalBridge } from './bridge'
import { Canvas } from './canvas'
import type { FocusState } from './canvas'
import { cardRefOf } from './card-ref'
import { ConnectionsModal } from './connections'
import type { AgentControlProps } from './connections'
import { Dialog, Menu } from './dialogs'
import type { DialogState, MenuState } from './dialogs'
import { pickRelinkPath } from './file-doc'
import { createFileSyncer } from './file-sync'
import { imageFileOf, isLocalImage, markedCopyForAgent, writeFlattened } from './image-flatten'
import type { FrameActions } from './frames'
import { Sidebar, sidebarCardIcon } from './sidebar'
import { AppStore } from './store'

const store = new AppStore()
// Doc and HTML card content lives in files: whenever a board changes, write pending bodies out to them.
const fileSync = createFileSyncer(store, (note) => store.setNotice(note))
store.afterCommit = (projectId) => fileSync.run(projectId)

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Rename a card; a file-backed card's file is renamed with it (same folder and extension). */
async function renameCardAndFile(projectId: string, cardId: string, title: string): Promise<void> {
  const b = store.board(projectId)
  const c = b && cardOf(b, cardId)
  if (!c) return
  const codebasePath = store.project(projectId)?.codebasePath
  // An image keeps its file name: its title is often a caption, and docs and code link to the picture by name.
  const file = cardKind(c) === 'image' ? undefined : cardFileOf(c)
  const next = file ? renamedFilePath(file, title) : undefined
  if (!file || !next || next === file || !cardFiles.available()) {
    store.commit(projectId, (cur) => renameCard(cur, cardId, title))
    return
  }
  try {
    await cardFiles.rename(resolveFilePath(codebasePath, file), resolveFilePath(codebasePath, next))
    store.commit(projectId, (cur) => patchCard(renameCard(cur, cardId, title), cardId, (x) => ({ ...x, props: { ...(x.props ?? {}), file: next } })))
  } catch (e) {
    store.commit(projectId, (cur) => renameCard(cur, cardId, title))
    store.setNotice(`Renamed the card, but not its file: ${errorText(e)}`)
  }
}

const agent = agentBridge()
let currentConnection: Connection | undefined

const runner = new Runner({
  agent: () => agent,
  connection: () => currentConnection,
  board: (id) => store.board(id),
  codebasePath: (id) => store.project(id)?.codebasePath,
  commit: (id, fn) => store.commit(id, fn),
  readElementContext: async (projectId, elementId) => {
    if (!boardStore.available()) return {}
    const [html, state, absPath] = await Promise.all([
      boardStore.readElementHtml(projectId, elementId).catch(() => null),
      boardStore.readElementState(projectId, elementId).catch(() => null),
      boardStore.elementAbsPath(projectId, elementId).catch(() => undefined),
    ])
    return { html: html ?? undefined, state, absPath }
  },
  assetAbsPath: async (projectId, name) => {
    if (!boardStore.available()) return undefined
    return boardStore.assetAbsPath(projectId, name).catch(() => undefined)
  },
})

window.addEventListener('beforeunload', () => store.flush())

const CONN_KEY = 'codeboard.canvas.connections.v1'
type ConnState = { connections: Connection[]; activeConnection: string }

function loadConnections(): ConnState {
  try {
    const raw = JSON.parse(localStorage.getItem(CONN_KEY) || 'null')
    if (raw) {
      const connections = savedConnections(raw.connections)
      return { connections, activeConnection: connections.some((c) => c.id === raw.activeConnection) ? raw.activeConnection : connections[0]?.id ?? '' }
    }
  } catch {
    /* corrupt storage */
  }
  return { connections: [], activeConnection: '' }
}

export function App() {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const projectId = snap.activeId
  const board = snap.boards[projectId] as Board | undefined
  const project = snap.projects.find((p) => p.id === projectId)
  const [focus, setFocus] = useState<FocusState | null>(null)
  const [connState, setConnState] = useState<ConnState>(loadConnections)
  const [providers, setProviders] = useState<ProviderStatus[]>([])
  const [connectionsOpen, setConnectionsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<'providers' | 'secrets' | 'devices'>('providers')
  const [connecting, setConnecting] = useState('')
  const [connectionError, setConnectionError] = useState('')
  const setupId = useRef('')
  const connModal = useRef<HTMLDialogElement>(null)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [dialog, setDialog] = useState<DialogState | null>(null)

  currentConnection = activeConnectionOf(connState)

  useEffect(() => {
    void store.init()
  }, [])
  useEffect(() => {
    try {
      localStorage.setItem(CONN_KEY, JSON.stringify(connState))
    } catch {
      /* storage unavailable */
    }
  }, [connState])
  useEffect(() => {
    void agent?.detect().then((r) => setProviders(r.providers)).catch(() => {})
  }, [])

  // Answer the Codeboard MCP server's board tools; agents see the board only through these.
  useEffect(() => listenForBoardTools({ store, fileSync, renameCardAndFile }), [])

  // Agent MCP `browser_open` requests spawn a live browser card on the calling thread's board (else the active one).
  useEffect(() => {
    if (!browserBridge.available()) return
    return browserBridge.onEvent((ev) => {
      if (ev.type !== 'open-card') return
      const pid = ev.projectId && store.board(ev.projectId) ? ev.projectId : store.getSnapshot().activeId
      const curBoard = pid ? store.board(pid) : undefined
      if (!pid || !curBoard) {
        void browserBridge.openCardReply(ev.requestId, { error: 'No active Codeboard project is open.' }).catch(() => {})
        return
      }
      const url = normalizeBrowserUrl(ev.url)
      const preset = ev.viewportPreset === 'mobile' ? 'mobile' : 'desktop'
      const cardW = preset === 'mobile' ? NODE_BROWSER_MOBILE_W : NODE_BROWSER_W
      const existingBrowser = [...rootCards(curBoard)].reverse().find((c) => cardKind(c) === 'browser')
      const base = existingBrowser
        ? { x: existingBrowser.x + cardNodeWidth(existingBrowser) + ROW_GAP, y: existingBrowser.y }
        : { x: 120, y: 120 }
      let createdId = ''
      store.commit(pid, (b) => {
        const spot = freeSpotNear(b, base.x, base.y, cardW)
        const r = addCard(b, {
          kind: 'browser',
          title: ev.title?.trim() || browserTitleFromUrl(url),
          props: { url, viewportPreset: preset },
          x: spot.x,
          y: spot.y,
        })
        createdId = r.id
        return r.board
      })
      void browserBridge.openCardReply(ev.requestId, { artifactId: createdId }).catch(() => {})
    })
  }, [])

  useEffect(() => {
    if (connectionsOpen) {
      if (!connModal.current?.open) connModal.current?.showModal()
    } else connModal.current?.close()
  }, [connectionsOpen])

  const commit = useCallback((fn: (b: Board) => Board) => store.commit(projectId, fn), [projectId])

  /** If leaving an empty newly created loose thread, remove it automatically. */
  const discardEmptyThread = useCallback(
    (id: string | undefined) => {
      if (!id) return
      const b = store.board(projectId)
      const c = b && cardOf(b, id)
      if (!c || !isThreadCard(c)) return
      const tp = threadPropsOf(c)
      if (!tp.forkOf && tp.messages.length === 0 && !childrenOf(b, c.id).length) {
        store.commit(projectId, (cur) => removeCard(cur, id))
      }
    },
    [projectId],
  )

  const unfocus = useCallback(() => {
    setFocus((cur) => {
      if (cur) discardEmptyThread(cur.id)
      return null
    })
  }, [discardEmptyThread])

  // Clear focus if the focused card was removed or archived.
  useEffect(() => {
    if (!focus || !board) return
    const c = cardOf(board, focus.id)
    if (!c || c.archived) setFocus(null)
  }, [board, focus])

  const openSettings = useCallback((section: 'providers' | 'secrets' | 'devices' = 'providers') => {
    setSettingsSection(section)
    setConnectionsOpen(true)
  }, [])

  function ensureConnection(): boolean {
    if (currentConnection) return true
    setConnectionError('Add an agent connection to start.')
    openSettings()
    return false
  }

  const openAddProjectDialog = () =>
    setDialog({
      kind: 'add-project',
      onSubmit: async (opts) => {
        await store.addProject(opts)
        setFocus(null)
      },
    })

  /** Open a card: select it and zoom the board onto it. */
  const focusFrame = useCallback(
    (frameId: string, initialRefs?: MessageRef[], targetProjectId?: string) => {
      const pid = targetProjectId ?? projectId
      setFocus((prev) => {
        if (prev && (prev.id !== frameId || pid !== projectId)) discardEmptyThread(prev.id)
        return { id: frameId, initialRefs, zoom: 'fit', seq: Date.now() }
      })
    },
    [projectId, discardEmptyThread],
  )

  const showNew = (id: string, extra?: Partial<FocusState>) =>
    setFocus((prev) => {
      if (prev && prev.id !== id) discardEmptyThread(prev.id)
      return { id, zoom: 'gentle', seq: Date.now(), ...extra }
    })

  const openRef = useCallback(
    (ref: MessageRef) => {
      const b = store.board(projectId)
      if (!b || ref.kind === 'drawing') return
      const target = cardOf(b, ref.id)
      if (target && !target.archived) focusFrame(target.id)
    },
    [projectId, focusFrame],
  )

  const spawnBrowser = (rawUrl: string, at: { x: number; y: number }) => {
    const url = normalizeBrowserUrl(rawUrl)
    let id = ''
    commit((b) => {
      const spot = freeSpotNear(b, at.x - NODE_BROWSER_W / 2, at.y - NODE_H / 2, NODE_BROWSER_W)
      const r = addCard(b, {
        kind: 'browser',
        title: browserTitleFromUrl(url),
        props: { url, viewportPreset: 'desktop' },
        x: spot.x,
        y: spot.y,
      })
      id = r.id
      return r.board
    })
    if (id) showNew(id)
  }

  const addBrowserAt = (at: { x: number; y: number }, url?: string) => {
    if (url) {
      spawnBrowser(url, at)
      return
    }
    setDialog({
      kind: 'text',
      title: 'Open browser card',
      label: 'URL (localhost or any website)',
      value: 'http://localhost:3000',
      submit: 'Open',
      onSubmit: (v) => spawnBrowser(v || 'http://localhost:3000', at),
    })
  }

  const addTerminalAt = (at: { x: number; y: number }) => {
    let id = ''
    commit((b) => {
      const spot = freeSpotNear(b, at.x - NODE_TERMINAL_W / 2, at.y - NODE_H / 2, NODE_TERMINAL_W)
      const r = addCard(b, {
        kind: 'terminal',
        title: 'Terminal',
        props: project?.codebasePath ? { cwd: project.codebasePath } : {},
        x: spot.x,
        y: spot.y,
      })
      id = r.id
      return r.board
    })
    if (id) showNew(id)
  }

  /** Delete a card for good (from the board or the archive), asking first unless it's an empty thread. */
  const deleteCardConfirmed = useCallback((pid: string, cardId: string) => {
    const b = store.board(pid)
    const item = b && cardOf(b, cardId)
    if (!item) return
    const codebasePath = store.project(pid)?.codebasePath
    const fileAbs = item.kind === 'html' ? undefined : cardAbsPath(item, codebasePath)
    // Files Codeboard made in .codeboard/files/ go to the Trash with their card; the user's own files stay put.
    const ownedFile = fileAbs && cardFileOf(item)?.startsWith(`${FILES_DIR}/`) ? fileAbs : undefined
    const perform = () => {
      // A reply still running is stopped first, so the agent doesn't keep working for a card that's gone.
      const cur = cardOf(store.board(pid)!, cardId)
      if (cur && isThreadCard(cur)) {
        for (const m of threadPropsOf(cur).messages) if (m.status === 'running') runner.cancel(pid, cardId, m.id)
      }
      store.commit(pid, (x) => removeCard(x, cardId))
      if (ownedFile && cardFiles.available()) {
        void cardFiles.trash(ownedFile).catch((e) => store.setNotice(`Couldn't move ${baseName(ownedFile)} to the Trash: ${errorText(e)}`))
      }
      if (item.kind === 'html' && boardStore.available()) {
        void boardStore.deleteElementFiles(pid, cardId).catch(() => {})
      }
      if (item.kind === 'terminal' && terminalBridge.available()) {
        void terminalBridge.dispose(cardId).catch(() => {})
      }
    }
    // An empty thread goes without asking.
    if (isThreadCard(item) && threadPropsOf(item).messages.length === 0) {
      perform()
      return
    }
    const kidCount = childrenOf(b, cardId).length
    const kidsNote = kidCount
      ? `Its ${kidCount} subcard${kidCount === 1 ? '' : 's'} move${kidCount === 1 ? 's' : ''} up to ${item.parentId ? 'its parent card' : 'the board'}.`
      : ''
    setDialog({
      kind: 'confirm',
      title: `Delete “${item.title}”?`,
      body: ownedFile
        ? `Its file ${baseName(ownedFile)} moves to the Trash.${kidsNote ? ` ${kidsNote}` : ''}`
        : fileAbs
          ? `The card is removed; the file stays on disk at ${fileAbs}.${kidsNote ? ` ${kidsNote}` : ''}`
          : kidsNote || "It's deleted for good.",
      submit: 'Delete',
      danger: true,
      onSubmit: perform,
    })
  }, [])

  const actions: FrameActions = {
    send: (threadId, text, quote, refs) => {
      if (!ensureConnection()) return
      const b = store.board(projectId)
      const marked = (refs ?? []).filter((r) => r.kind === 'card' && r.cardKind === 'image' && b && hasVisibleAnnotations(cardOf(b, r.id)))
      if (!marked.length) return runner.send(projectId, threadId, text, quote, refs)
      // An image with marks goes to the agent as a copy with the marks drawn in (the original stays as it is).
      void Promise.all(
        (refs ?? []).map(async (r) => {
          const c = marked.includes(r) && b ? cardOf(b, r.id) : undefined
          if (!c || !isLocalImage(c)) return r
          try {
            const source = await imageFileOf(c, projectId, project?.codebasePath)
            return source ? { ...r, marked: await markedCopyForAgent(projectId, c, source) } : r
          } catch (e) {
            store.setNotice(`Sent “${c.title}” without its marks: ${errorText(e)}`)
            return r
          }
        }),
      ).then((withMarks) => runner.send(projectId, threadId, text, quote, withMarks))
    },
    retry: (threadId, replyId) => ensureConnection() && runner.retry(projectId, threadId, replyId),
    cancel: (threadId, replyId) => runner.cancel(projectId, threadId, replyId),
    respondRequest: (threadId, replyId, requestId, response) =>
      runner.respondRequest(projectId, threadId, replyId, requestId, response),
    fork: (threadId, messageId, quote) => {
      let id: string | undefined
      commit((b) => {
        const r = forkThread(b, threadId, messageId, quote, Date.now())
        id = r.id
        return r.board
      })
      return id
    },
    archiveCards: (cardIds) => {
      commit((b) => archiveCards(b, cardIds))
    },
    convertForkToDoc: (forkId) => {
      let docId: string | undefined
      commit((b) => {
        const r = convertForkToDoc(b, forkId)
        docId = r.docId
        return r.board
      })
      if (docId) showNew(docId)
    },
    toggleBrowserDevTools: (browserCardId) => {
      commit((b) => {
        const br = cardOf(b, browserCardId)
        if (!br) return b
        const existing = childrenOf(b, browserCardId).find((k) => k.kind === 'devtools')
        if (existing) {
          const nextActive = br.activeChildId === existing.id ? undefined : existing.id
          return selectCardChild(b, browserCardId, nextActive)
        }
        return addCard(b, {
          kind: 'devtools',
          title: 'DevTools',
          parentId: browserCardId,
          lockedToParent: true,
          x: 0,
          y: 0,
        }).board
      })
    },
    deleteCard: (cardId) => deleteCardConfirmed(projectId, cardId),
    toggleSidebar: (cardId, open) => {
      commit((b) => toggleCardSidebar(b, cardId, open))
    },
    selectChild: (parentId, childId) => {
      commit((b) => selectCardChild(b, parentId, childId))
    },
    addChildCard: (parentId, kind: CardKind, opts) => {
      let id: string | undefined
      commit((b) => {
        const props: Record<string, unknown> = {}
        if (kind === 'terminal' && project?.codebasePath) props.cwd = project.codebasePath
        if (kind === 'browser') {
          props.url = normalizeBrowserUrl(opts?.url || 'http://localhost:3000')
          props.viewportPreset = 'desktop'
        }
        const r = addCard(b, {
          kind,
          title: opts?.title || (kind === 'thread' ? 'New thread' : getCardCore(kind).label),
          props,
          parentId,
          ...(opts?.lockedToParent ? { lockedToParent: true } : {}),
          x: 0,
          y: 0,
        })
        id = r.id
        return r.board
      })
      return id
    },
    attachCard: (cardId, parentId) => {
      commit((b) => attachCard(b, cardId, parentId))
    },
    makeMain: (cardId) => {
      commit((b) => makeMainCard(b, cardId))
    },
    promoteCard: (cardId, at) => {
      commit((b) => promoteCard(b, cardId, at))
    },
    openBrowserUrl: (url, nearCardId) => {
      const b = store.board(projectId)
      const near = b && nearCardId ? cardOf(b, nearCardId) : undefined
      const base = near ? { x: near.x + cardNodeWidth(near) + ROW_GAP, y: near.y } : { x: 400, y: 260 }
      spawnBrowser(url, base)
    },
    // "Ask agent" (header button or a widget's codeboard.askAgent(prompt)): reopen the card's thread, or attach a new
    // one, with the card referenced. A prompt is sent unless that thread is busy (so a widget can't pile up runs).
    askAboutCard: (cardId, prompt) => {
      const b = store.board(projectId)
      const c = b && cardOf(b, cardId)
      if (!b || !c) return
      const ref = cardRefOf(c)
      // Nearest thread above the card, else the card's own latest thread subcard, else a new one attached to it.
      let threadId =
        ancestorsOf(b, c).find((a) => isThreadCard(a) && !a.archived)?.id ??
        childrenOf(b, c.id)
          .filter((k) => isThreadCard(k) && !k.archived)
          .sort((x, y) => y.createdAt - x.createdAt)[0]?.id
      if (!threadId) {
        commit((cur) => {
          const r = addCard(cur, { kind: 'thread', title: 'New thread', parentId: c.id, x: 0, y: 0 })
          threadId = r.id
          return r.board
        })
      }
      if (!threadId) return
      const text = (prompt ?? '').trim()
      const target = cardOf(store.board(projectId)!, threadId)
      if (text && target && !isRunning(target)) {
        actions.send(threadId, text, undefined, [ref])
        focusFrame(threadId)
      } else {
        focusFrame(threadId, [ref])
      }
    },
    openRef,
    saveDocBody: (cardId, body) => {
      commit((b) => patchCard(b, cardId, (a) => ({ ...a, body, updatedAt: Date.now() })))
    },
    updateLiveContext: (cardId, context) => {
      commit((b) => patchCard(b, cardId, (a) => (a.liveContext === context ? a : { ...a, liveContext: context })))
    },
    updateCardStatus: (cardId, status) => {
      commit((b) =>
        patchCard(b, cardId, (a) => {
          if (!status) {
            if (!a.statusBadge) return a
            const { statusBadge: _drop, ...rest } = a
            return rest
          }
          if (a.statusBadge?.label === status.label && a.statusBadge?.tone === status.tone) return a
          return { ...a, statusBadge: status }
        }),
      )
    },
    updateCardProps: (cardId, patch, opts) => {
      commit((b) =>
        patchCard(b, cardId, (c) => {
          const next: Card = { ...c, props: { ...(c.props ?? {}), ...patch }, updatedAt: Date.now() }
          if (opts?.resetWidth) delete next.cardW
          return next
        }),
      )
    },
    renameCard: (cardId, title) => {
      void renameCardAndFile(projectId, cardId, title)
    },
    relinkFile: (cardId) => {
      void relinkFile(cardId)
    },
    addAnnotation: (cardId, shape) => commit((b) => addAnnotation(b, cardId, shape)),
    updateAnnotation: (cardId, id, patch) => commit((b) => updateAnnotation(b, cardId, id, patch)),
    removeAnnotations: (cardId, ids) => commit((b) => removeAnnotations(b, cardId, ids)),
    flattenImage: (cardId) => flattenImage(cardId),
    addImageCard: (parentId, dataUrl, title) => {
      if (!projectId || !boardStore.available()) return
      void boardStore
        .importAsset({ projectId, dataUrl, filename: `${title.replace(/[^\w.-]+/g, '-').slice(0, 60) || 'screenshot'}.png` })
        .then((imported) => {
          commit((b) => addCard(b, { kind: imported.kind, title, asset: imported.name, parentId, x: 0, y: 0 }).board)
        })
        .catch(() => {})
    },
    openSettings,
  }

  // ─── Board actions ─────────────────────────────────────────────────────────

  const newThreadAt = (x: number, y: number) => {
    let id = ''
    commit((b) => {
      const r = addThread(b, { x, y })
      id = r.id
      return r.board
    })
    if (id) showNew(id)
  }

  const importMediaData = async (files: { dataUrl?: string; filePath?: string; filename: string }[], at: { x: number; y: number }) => {
    if (!projectId || !boardStore.available()) return
    for (const f of files) {
      try {
        const imported = await boardStore.importAsset({ projectId, filePath: f.filePath, dataUrl: f.dataUrl, filename: f.filename })
        const label = f.filename.replace(/\.[^.]+$/, '') || (imported.kind === 'video' ? 'Video' : 'Image')
        commit((b) => {
          const spot = freeSpotNear(b, at.x - NODE_MEDIA_W / 2, at.y - NODE_H / 2, NODE_MEDIA_W)
          return addCard(b, {
            kind: imported.kind,
            title: label,
            asset: imported.name,
            x: spot.x,
            y: spot.y,
          }).board
        })
      } catch {
        /* skip unsupported file */
      }
    }
  }

  // ─── File-backed cards ─────────────────────────────────────────────────────

  /** Open files as cards (the extension picks the card type). A file that already has a card focuses that card. */
  const openFilesAt = (paths: string[], at: { x: number; y: number }) => {
    const codebasePath = project?.codebasePath
    let lastId = ''
    let shift = 0
    const skipped: string[] = []
    for (const p of paths) {
      const cur = store.board(projectId)
      if (!cur) return
      const existing = findCardForFile(cur, codebasePath, p)
      if (existing) {
        lastId = existing.id
        continue
      }
      const kind = cardKindForFile(p)
      if (!kind) {
        skipped.push(baseName(p))
        continue
      }
      const w = getCardCore(kind).defaultWidth
      commit((b) => {
        const spot = freeSpotNear(b, Math.round(at.x - w / 2 + shift), Math.round(at.y - 40 + shift), w)
        const r = addCard(b, { kind, title: titleFromPath(p), props: { file: toStoredPath(codebasePath, p) }, x: spot.x, y: spot.y })
        lastId = r.id
        return r.board
      })
      shift += 36
    }
    if (skipped.length) store.setNotice(`Codeboard can't open ${skipped.join(', ')} yet.`)
    if (lastId) focusFrame(lastId)
  }

  const openFileDialog = (at: { x: number; y: number }) => {
    if (!cardFiles.available()) return
    void cardFiles
      .openDialog({ extensions: openableExtensions(), defaultPath: project?.codebasePath })
      .then((paths) => paths.length && openFilesAt(paths, at))
      .catch((e) => store.setNotice(`Couldn't open the file: ${errorText(e)}`))
  }

  /** New ▸ Doc / Sheet: a new file in .codeboard/files/ (docs stay in board.json in projects without a folder). */
  const newFileAt = async (kind: 'doc' | 'sheet', at: { x: number; y: number }) => {
    const codebasePath = project?.codebasePath
    const core = getCardCore(kind)
    if (!codebasePath || !cardFiles.available()) {
      if (kind === 'sheet') {
        store.setNotice('Link a project folder to this board to create spreadsheets.')
        return
      }
      let id = ''
      commit((b) => {
        const r = addCard(b, { kind, title: 'Untitled doc', x: Math.round(at.x - core.defaultWidth / 2), y: Math.round(at.y - 40) })
        id = r.id
        return r.board
      })
      if (id) showNew(id)
      return
    }
    try {
      await fileSync.filesDirReady(codebasePath)
      const created = await cardFiles.createFile({
        dir: resolveFilePath(codebasePath, FILES_DIR),
        stem: kind === 'doc' ? 'Untitled doc' : 'Untitled sheet',
        ext: core.files?.newExtension ?? 'md',
        kind,
      })
      let id = ''
      commit((b) => {
        const r = addCard(b, {
          kind,
          title: titleFromPath(created.path),
          props: { file: toStoredPath(codebasePath, created.path) },
          x: Math.round(at.x - core.defaultWidth / 2),
          y: Math.round(at.y - 40),
        })
        id = r.id
        return r.board
      })
      if (id) showNew(id)
    } catch (e) {
      store.setNotice(`Couldn't create the file: ${errorText(e)}`)
    }
  }

  /** A file card's file went missing: point the card at another file. */
  const relinkFile = async (cardId: string) => {
    const codebasePath = project?.codebasePath
    const c = cardOf(store.board(projectId)!, cardId)
    if (!c || !cardFiles.available()) return
    const picked = await pickRelinkPath(cardAbsPath(c, codebasePath)).catch(() => undefined)
    if (!picked) return
    commit((b) => patchCard(b, cardId, (x) => ({ ...x, props: { ...(x.props ?? {}), file: toStoredPath(codebasePath, picked) } })))
  }

  /** "Save to project folder…" (files in .codeboard/files/) or "Move file…": move the file and keep the card on it. */
  const moveCardFile = async (cardId: string) => {
    const codebasePath = project?.codebasePath
    const c = cardOf(store.board(projectId)!, cardId)
    const abs = cardAbsPath(c, codebasePath)
    if (!c || !abs || !cardFiles.available()) return
    const inFilesDir = cardFileOf(c)?.startsWith(`${FILES_DIR}/`)
    const target = await cardFiles
      .saveDialog({
        title: inFilesDir ? 'Save to project folder' : 'Move file',
        defaultPath: inFilesDir && codebasePath ? resolveFilePath(codebasePath, baseName(abs)) : abs,
      })
      .catch(() => null)
    if (!target || target === abs) return
    try {
      await cardFiles.rename(abs, target)
      commit((b) =>
        patchCard(b, cardId, (x) => ({ ...x, title: titleFromPath(target), props: { ...(x.props ?? {}), file: toStoredPath(codebasePath, target) } })),
      )
    } catch (e) {
      store.setNotice(`Couldn't move the file: ${errorText(e)}`)
    }
  }

  /** Right-click add menu: create a card of `kind` at the clicked board point. Unknown kinds use the generic creator. */
  const addCardAt = (kind: CardKind, at: { x: number; y: number }) => {
    if (kind === 'thread') return newThreadAt(at.x - NODE_THREAD_W / 2, at.y - 60)
    if (kind === 'doc' || kind === 'sheet') return void newFileAt(kind as 'doc' | 'sheet', at)
    if (kind === 'browser') return addBrowserAt(at)
    if (kind === 'terminal') return addTerminalAt(at)
    if (kind === 'image' || kind === 'video') {
      if (!boardStore.available()) return
      // Pictures already in the project open in place; anything from elsewhere is copied into the board's assets.
      void boardStore
        .pickMedia()
        .then((paths) => {
          const inPlace = paths.filter((p) => cardKindForFile(p) === 'image' && projectRelative(project?.codebasePath, p) !== undefined)
          if (inPlace.length) openFilesAt(inPlace, at)
          const copied = paths.filter((p) => !inPlace.includes(p))
          return importMediaData(copied.map((p) => ({ filePath: p, filename: p.split(/[\\/]/).pop() || 'media' })), at)
        })
        .catch(() => {})
      return
    }
    const core = getCardCore(kind)
    const w = core.defaultWidth
    const starterHtml =
      kind === 'html'
        ? '<!doctype html>\n<html><body style="font-family:system-ui;padding:24px;color:#ddd;background:#18191c">\n  <h2>New HTML card</h2>\n  <p>Ask a thread to build something here.</p>\n</body></html>\n'
        : undefined
    // An HTML card's body is written to its index.html by the file sync, then cleared from the board.
    let id = ''
    commit((b) => {
      const r = addCard(b, {
        kind,
        title: core.label,
        ...(starterHtml ? { body: starterHtml } : {}),
        x: Math.round(at.x - w / 2),
        y: Math.round(at.y - 40),
      })
      id = r.id
      return r.board
    })
    if (id) showNew(id)
  }

  const startThreadWithRefs = (refs: MessageRef[], at: { x: number; y: number }) => {
    let id = ''
    commit((b) => {
      const spot = freeSpotNear(b, at.x - NODE_THREAD_W / 2, at.y - NODE_H / 2, NODE_THREAD_W)
      const r = addThread(b, spot)
      id = r.id
      return r.board
    })
    if (id) showNew(id, refs.length ? { initialRefs: refs } : undefined)
  }

  const addRefsToThread = (threadId: string, refs: MessageRef[]) => {
    focusFrame(threadId, refs.length ? refs : undefined)
  }

  /** Flatten an image card's marks into a new PNG; the card shows it (marks cleared), or a new card does. */
  const flattenImage = (cardId: string) => {
    const b = store.board(projectId)
    const c = b && cardOf(b, cardId)
    if (!c || !cardFiles.available() || !boardStore.available()) return
    const codebasePath = project?.codebasePath
    const run = async (mode: 'replace' | 'new') => {
      try {
        const cur = cardOf(store.board(projectId)!, cardId) ?? c
        const source = await imageFileOf(cur, projectId, codebasePath)
        if (!source) throw new Error('this image has no file on this computer')
        const file = toStoredPath(codebasePath, await writeFlattened(projectId, cur, source))
        if (mode === 'replace') return commit((x) => replaceImageWithFlattened(x, cardId, file))
        let newId = ''
        commit((x) => {
          const self = cardOf(x, cardId) ?? cur
          const root = rootOfCard(x, self)
          const w = cardNodeWidth(self)
          const spot = freeSpotNear(x, root.x + cardNodeWidth(root) + ROW_GAP, root.y, w)
          const r = addCard(x, { kind: 'image', title: `${self.title} (marked)`, props: { file }, x: spot.x, y: spot.y })
          newId = r.id
          return r.board
        })
        if (newId) showNew(newId)
      } catch (e) {
        store.setNotice(`Couldn't flatten the marks: ${errorText(e)}`)
      }
    }
    setDialog({
      kind: 'confirm',
      title: 'Flatten the marks?',
      body: 'Saves a copy of the picture with the marks drawn in, as a new PNG in .codeboard/assets/. The original file is not changed.',
      submit: 'Replace on this card',
      onSubmit: () => void run('replace'),
      alt: { label: 'New card', onSubmit: () => void run('new') },
    })
  }

  /**
   * Where each image in dropped reply Markdown lives: a file in the project (copied into the board's assets only
   * when it's outside the project) or a web URL. Without a project folder, board assets and URLs stay as they are.
   */
  const resolveDropImages = async (content: string): Promise<Map<string, ResolvedImage> | undefined> => {
    const imgs = markdownImages(content)
    if (!imgs.length || !boardStore.available()) return undefined
    const map = new Map<string, ResolvedImage>()
    await Promise.all(
      imgs.map(async ({ src }) => {
        if (!project?.codebasePath) {
          const kind = classifyImageSrc(src).kind
          if (kind === 'remote' || kind === 'name') map.set(src, { url: src })
          return
        }
        const r = await boardStore.resolveImageSrc(projectId, src).catch(() => undefined)
        if (r) map.set(src, r)
      }),
    )
    return map
  }

  /** A dropped reply becomes a card; an HTML card's body reaches its index.html through the file sync. */
  const dropChatToCard = async (content: string, at: { x: number; y: number }): Promise<string | undefined> => {
    const images = await resolveDropImages(content)
    let createdId: string | undefined
    commit((b) => {
      const r = createCardFromChatDrop(b, content, at, Date.now(), images)
      createdId = r.id
      return r.board
    })
    return createdId
  }

  const frameMenu = (id: string, x: number, y: number) => {
    const b = store.board(projectId)
    const item = b && cardOf(b, id)
    if (!item) return
    const kind = cardKind(item)
    const ref = cardRefOf(item)
    const fileOfItem = kind === 'html' || !cardFiles.available() ? undefined : cardAbsPath(item, project?.codebasePath)

    setMenu({
      x,
      y,
      items: [
        {
          label: item.sidebarOpen ? 'Hide sidebar' : 'Show sidebar',
          onClick: () => actions.toggleSidebar(id),
        },
        ...(isThreadCard(item) ? [{ label: 'Archive', onClick: () => actions.archiveCards([id]) }] : []),
        {
          label: 'Reference in new thread',
          onClick: () =>
            startThreadWithRefs([ref], {
              x: item.x + cardNodeWidth(item) + ROW_GAP,
              y: item.y,
            }),
        },
        {
          label: 'Rename…',
          onClick: () =>
            setDialog({
              kind: 'text',
              title: `Rename ${getCardCore(kind).label.toLowerCase()}`,
              label: 'Name',
              value: item.title,
              submit: 'Rename',
              onSubmit: (v) => v.trim() && void renameCardAndFile(projectId, id, v.trim()),
            }),
        },
        ...(fileOfItem
          ? [
              { label: 'Show in Finder', onClick: () => void cardFiles.reveal(fileOfItem).catch(() => {}) },
              {
                label: cardFileOf(item)?.startsWith(`${FILES_DIR}/`) ? 'Save to project folder…' : 'Move file…',
                onClick: () => void moveCardFile(id),
              },
            ]
          : []),
        {
          label: getCardCore(kind).deleteLabel,
          danger: true,
          onClick: () => deleteCardConfirmed(projectId, id),
        },
      ],
    })
  }

  const projectMenu = (proj: Project, rect: DOMRect) =>
    setMenu({
      x: rect.left,
      y: rect.bottom + 4,
      items: [
        {
          label: 'Open board',
          onClick: () => {
            void store.open(proj.id)
            unfocus()
          },
        },
        {
          label: 'Rename…',
          onClick: () =>
            setDialog({
              kind: 'text',
              title: 'Rename project',
              label: 'Name',
              value: proj.name,
              submit: 'Rename',
              onSubmit: (v) => v.trim() && void store.renameProject(proj.id, v.trim()),
            }),
        },
        {
          label: proj.codebasePath ? 'Change project folder…' : 'Link a project folder…',
          onClick: async () => {
            const chosen = await boardStore.pickCodebase().catch(() => null)
            if (chosen) await store.setProjectFolder(proj.id, chosen)
          },
        },
        {
          label: 'Remove project…',
          danger: true,
          onClick: () =>
            setDialog({
              kind: 'confirm',
              title: `Remove “${proj.name}”?`,
              body: proj.codebasePath
                ? 'Removes this project from the sidebar. Your folder and .codeboard/ files stay untouched on disk.'
                : 'Its board and every card on it are deleted.',
              submit: 'Remove',
              danger: true,
              onSubmit: () => void store.deleteProject(proj.id),
            }),
        },
      ],
    })

  // ─── Connections ───────────────────────────────────────────────────────────

  async function connectProvider(conn: Connection) {
    if (!agent || setupId.current) return
    setupId.current = conn.id
    setConnectionError('')
    setConnecting(conn.name)
    try {
      const status = await agent.connect(conn)
      if (setupId.current !== conn.id) return
      if (!conn.command?.trim()) setProviders((old) => (old.some((p) => p.id === status.id) ? old.map((p) => (p.id === status.id ? status : p)) : [...old, status]))
      const saved = connState.connections.find((c) => c.id === conn.id)
      const selected = saved ? reconcileConnections([saved], [status])[0] : conn
      const ready = { ...selected, model: selected.model || status.defaultModel, catalog: status.modelOptions }
      setConnState((old) => ({
        activeConnection: ready.id,
        connections: old.connections.some((c) => c.id === ready.id) ? old.connections.map((c) => (c.id === ready.id ? ready : c)) : [...old.connections, ready],
      }))
      setConnectionsOpen(false)
    } catch (e) {
      if (setupId.current === conn.id) setConnectionError(e instanceof Error ? e.message : String(e))
    } finally {
      if (setupId.current === conn.id) {
        setupId.current = ''
        setConnecting('')
      }
    }
  }

  function closeConnections() {
    if (setupId.current) {
      setupId.current = ''
      void agent?.cancelConnect().catch(() => {})
      setConnecting('')
    }
    setConnectionError('')
    setConnectionsOpen(false)
  }

  // ─── Render ────────────────────────────────────────────────────────────────

  const busy = new Set(Object.values(snap.boards).filter((b) => b.cards.some(isRunning)).map((b) => b.projectId))
  // Memoized: every card gets these, so a new object each render would re-render every card.
  const agentControls = useMemo<AgentControlProps>(
    () => ({
      connections: connState.connections,
      activeId: connState.activeConnection,
      providers,
      onSelect: (id) => setConnState((s) => ({ ...s, activeConnection: id })),
      onModelChange: (id, model) => setConnState((s) => ({ ...s, connections: s.connections.map((c) => (c.id === id ? { ...c, model } : c)) })),
      onSelectModel: (id, model) =>
        setConnState((s) => ({
          activeConnection: id,
          connections: s.connections.map((c) => (c.id === id ? { ...c, model } : c)),
        })),
      onEffortChange: (id, effort: ThinkingLevel) =>
        setConnState((s) => ({
          activeConnection: id,
          connections: s.connections.map((c) => (c.id === id ? { ...c, effort } : c)),
        })),
      onManage: () => openSettings('providers'),
    }),
    [connState, providers, openSettings],
  )
  const sideFooter = (
    <div className="side-footer">
      <button type="button" className="settings-btn" aria-label="Settings" onClick={() => openSettings()}>
        <Settings size={15} />
        <span>Settings</span>
      </button>
    </div>
  )

  const [sidebarManual, setSidebarManual] = useState<boolean | null>(null)
  const [narrowWindow, setNarrowWindow] = useState(() => (typeof window !== 'undefined' ? window.innerWidth <= 1060 : false))
  useEffect(() => {
    const onResize = () => setNarrowWindow(window.innerWidth <= 1060)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const sidebarOpen = sidebarManual ?? !narrowWindow

  const focusedCard = board && focus ? cardOf(board, focus.id) : undefined
  const activeCardCount = board ? board.cards.filter((c) => !c.archived).length : 0

  return (
    <div className={`shell${sidebarOpen ? '' : ' sidebar-collapsed'}`}>
      {sidebarOpen && (
        <Sidebar
          projects={snap.projects}
          boards={snap.boards}
          activeId={projectId}
          focusId={focus?.id ?? null}
          busy={busy}
          openProjectBoard={(id) => {
            void store.open(id)
            unfocus()
          }}
          openSidebarFrame={(pid, cardId) => {
            void store.open(pid).then(() => focusFrame(cardId, undefined, pid))
          }}
          restoreArchived={(pid, cardId) => {
            store.commit(pid, (b) => restoreCard(b, cardId))
            void store.open(pid).then(() => focusFrame(cardId, undefined, pid))
          }}
          deleteArchived={deleteCardConfirmed}
          newProject={openAddProjectDialog}
          projectMenu={projectMenu}
          footer={sideFooter}
        />
      )}

      <main className="center">
        <div className="dragstrip drag" />
        <header className="crumbs">
          <button
            type="button"
            className="iconbtn crumb-sidebar-btn"
            aria-label={sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
            title={sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
            aria-pressed={sidebarOpen}
            onClick={() => setSidebarManual((prev) => !(prev ?? !narrowWindow))}
          >
            <PanelLeft size={15} />
          </button>
          {focusedCard ? (
            <>
              <button
                type="button"
                className="thread-name crumb-btn crumb-project"
                onClick={unfocus}
                title={`Back to ${project?.name ?? 'board'}`}
                aria-label={`Back to ${project?.name ?? 'board'}`}
              >
                {project?.name || 'Codeboard'}
              </button>
              <span className="crumb-sep">/</span>
              <span className="frame-title">
                {sidebarCardIcon(focusedCard)}
                <span>{focusedCard.title}</span>
              </span>
              <span className="grow" />
            </>
          ) : (
            <>
              <button type="button" className="thread-name crumb-btn" onClick={unfocus} title={project?.codebasePath}>
                {project?.name ?? ''}
              </button>
              {project?.codebasePath && <span className="crumb-path">{project.codebasePath}</span>}
              <span className="grow" />
            </>
          )}
          {snap.error && (
            <span className="receipt" role="alert">
              {snap.error}
            </span>
          )}
          {snap.notice && (
            <span className="receipt notice" role="status">
              {snap.notice}
              <button type="button" className="iconbtn" aria-label="Dismiss notice" onClick={() => store.setNotice('')}>
                <X size={12} />
              </button>
            </span>
          )}
          {board && activeCardCount > 0 && (
            <div className="crumb-actions">
              <span className="crumb-pill">
                {activeCardCount} {activeCardCount === 1 ? 'card' : 'cards'}
              </span>
              <button
                type="button"
                className="crumb-action-btn"
                title="Fit all cards in view"
                aria-label="Fit board"
                onClick={() => {
                  const cam = (window as unknown as { __codeboardCamera?: { fit(ids: string[], opts?: object): void } }).__codeboardCamera
                  cam?.fit([], { padding: 36, top: 32, bottom: 76, duration: 320 })
                }}
              >
                <Scan size={12} />
                <span>Fit</span>
              </button>
            </div>
          )}
        </header>
        <div className="stage">
          {snap.loading && (
            <p className="empty pad">
              <Loader2 size={14} className="spin" /> Loading…
            </p>
          )}
          {!snap.loading && !board && (
            <div className="empty-board-cta">
              <FolderPlus size={28} />
              <h2>Open or create a project folder</h2>
              <p>
                Codeboard stores your board, media, drawings, and agent-built HTML elements in <code>.codeboard/</code> inside your project repository.
              </p>
              <button type="button" className="action" onClick={openAddProjectDialog}>
                <Plus size={14} /> Add project
              </button>
            </div>
          )}
          {board && (
            <Canvas
              key={projectId}
              board={board}
              codebasePath={project?.codebasePath}
              focus={focus}
              actions={actions}
              agentControls={agentControls}
              keysBlocked={Boolean(menu || dialog || connectionsOpen)}
              unfocus={unfocus}
              onConsumedInitialRefs={() => setFocus((cur) => (cur?.initialRefs ? { ...cur, initialRefs: undefined } : cur))}
              move={(id, x, y) => commit((b) => moveCard(b, id, x, y))}
              resizeCard={(id, rect) => commit((b) => resizeCard(b, id, rect))}
              frameMenu={frameMenu}
              addDrawing={(shape) => commit((b) => addDrawing(b, shape).board)}
              updateDrawing={(id, patch) => commit((b) => updateDrawing(b, id, patch))}
              moveDrawings={(ids, dx, dy) => commit((b) => moveDrawings(b, ids, dx, dy))}
              removeDrawings={(ids) => commit((b) => removeDrawings(b, ids))}
              undoDrawing={() => commit((b) => undoDrawing(b))}
              importMediaData={importMediaData}
              addBrowserAt={addBrowserAt}
              addCardAt={addCardAt}
              createCardFromChatDrop={dropChatToCard}
              openFilesAt={openFilesAt}
              openFileDialog={openFileDialog}
              startThreadWithRefs={startThreadWithRefs}
              addRefsToThread={addRefsToThread}
              saveDrawingSnapshot={async (dataUrl) => {
                if (!boardStore.available()) return undefined
                const imported = await boardStore.importAsset({ projectId, dataUrl, filename: 'sketch-ref.png' }).catch(() => null)
                return imported?.name
              }}
            />
          )}
        </div>
      </main>

      {menu && <Menu state={menu} onClose={() => setMenu(null)} />}
      {dialog && <Dialog state={dialog} onClose={() => setDialog(null)} />}

      <dialog ref={connModal} className="modal settings-modal" aria-label="Settings" onClose={closeConnections} onCancel={closeConnections}>
        <div className="modalhead">
          <span>Settings</span>
          <button type="button" className="iconbtn" aria-label="Close" onClick={closeConnections}>
            <X size={16} />
          </button>
        </div>
        {connectionsOpen && (
          <ConnectionsModal
            initialSection={settingsSection}
            connections={connState.connections}
            activeId={connState.activeConnection}
            providers={providers}
            connecting={connecting}
            error={connectionError}
            projectId={projectId}
            onSelect={(id) => setConnState((s) => ({ ...s, activeConnection: id }))}
            onAdd={(c) => void connectProvider(c)}
            onUpdate={(id, patch) =>
              setConnState((s) => ({
                ...s,
                connections: s.connections.map((x) => (x.id === id ? { ...x, ...patch } : x)),
              }))
            }
            onRefresh={async () => {
              if (!agent?.probe) return
              const commands: Record<string, string> = {}
              for (const c of connState.connections) {
                if (c.command) commands[c.provider] = c.command
              }
              const res = await agent.probe(commands).catch(() => null)
              if (res?.providers) setProviders(res.providers)
            }}
            onRemove={(id) =>
              setConnState((s) => {
                const connections = s.connections.filter((c) => c.id !== id)
                return { connections, activeConnection: s.activeConnection === id ? connections[0]?.id ?? '' : s.activeConnection }
              })
            }
          />
        )}
      </dialog>
    </div>
  )
}
