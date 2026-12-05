import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  FolderCog,
  FolderOpen,
  LayoutGrid,
  Link2,
  Pencil,
  Plus,
  Sparkles,
  Terminal,
  Trash2,
  Unlink,
  X,
} from 'lucide-react'
import '@fontsource-variable/geist'
import '@fontsource/ibm-plex-mono/latin-400.css'
import { activeConnectionOf, reconcileConnections, savedConnections } from './model'
import type { Connection } from './model'
import { bridge } from './live'
import type { ProviderStatus } from './live'
import { ConnectionPanel, ConnectionsModal } from './connections'
import {
  classifyPromptIntent,
  collectBoardRelationships,
  computeBoardGraph,
  createBlankBoard,
  findInlineLinks,
  formatRelativeAge,
  estimateCardHeight,
  isEmptyElement,
  mutateSelectionLink,
  normalizeBoard,
  PROJECT_COLORS,
  removeElementLinksFromBody,
  removeQuestionFromBody,
  slugify,
  uniqueElementId,
} from './canvas-model'
import type {
  Board,
  BoardSummary,
  CanvasElement,
  CanvasProject,
  CardPromptEntry,
  ElementKind,
  QuestionThread,
  SelectionTarget,
  ViewportState,
} from './canvas-model'
import { ensureHtmlBody, escapeAttr, escapeHtml, formatHtmlCanvasLink } from './html-codec'
import { createLifeProject, createToddlerStageBoard, LIFE_CODEBASE_DEFAULT } from './seed-toddler'
import { boardStore, openExternalUrl } from './board-bridge'
import { runCanvasBoardAction, runCanvasQuestion } from './canvas-ai'
import { FreeCanvas } from './free-canvas'
import type { FreeCanvasHandle } from './free-canvas'
import type { ElementContextRequest } from './element-card'
import type { LinkActivation } from './rich-body'
import {
  AiPromptPopover,
  clampWindowPosition,
  ContextMenu,
  LinkPickerPopover,
  PeekWindow,
} from './popovers'
import type { ContextMenuItem, PeekWindowState } from './popovers'
import './style.css'

const CONN_STORAGE_KEY = 'codeboard.canvas.connections.v1'
const ACTIVE_BOARD_KEY = 'codeboard.canvas.activeBoard.v1'
const agent = bridge()

type SavedConnState = { connections: Connection[]; activeConnection: string }

function loadConnections(): SavedConnState {
  try {
    const raw = JSON.parse(localStorage.getItem(CONN_STORAGE_KEY) || 'null')
    if (raw) {
      const connections = savedConnections(raw.connections)
      const activeConnection = connections.some((c) => c.id === raw.activeConnection)
        ? raw.activeConnection
        : connections[0]?.id ?? ''
      return { connections, activeConnection }
    }
  } catch {
    /* ignore corrupt localStorage */
  }
  return { connections: [], activeConnection: '' }
}

type ActiveContextMenu = {
  x: number
  y: number
  quote?: string
  items: ContextMenuItem[]
}

type ActiveLinkPicker = {
  elementId: string
  selection: SelectionTarget
  selectedText: string
  anchor: { x: number; y: number; width?: number; height?: number }
  initialTargetId?: string
  initialRelationship?: string
}

type ActiveAiPrompt = {
  elementId: string
  selection?: SelectionTarget
  selectedText?: string
  anchor: { x: number; y: number; width?: number; height?: number }
}

const CHART_TEMPLATE = [
  '<table>',
  '<thead><tr><th><p>Column</p></th><th><p>Detail</p></th></tr></thead>',
  '<tbody>',
  '<tr><td><p>Row 1</p></td><td><p>Double-click any cell to edit directly</p></td></tr>',
  '<tr><td><p>Row 2</p></td><td><p>Highlight text and right-click to link or ask AI</p></td></tr>',
  '</tbody>',
  '</table>',
].join('')

function folderBaseName(p?: string): string {
  if (!p) return ''
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || p
}

function projectInitial(name: string): string {
  const ch = name.trim().charAt(0)
  return ch ? ch.toUpperCase() : 'P'
}

function App() {
  const [connState, setConnState] = useState<SavedConnState>(loadConnections)
  const [providers, setProviders] = useState<ProviderStatus[]>([])
  const [connecting, setConnecting] = useState('')
  const [connectionError, setConnectionError] = useState('')
  const [connectionsOpen, setConnectionsOpen] = useState(false)
  const setupId = useRef('')
  const connModal = useRef<HTMLDialogElement>(null)

  const [projects, setProjects] = useState<CanvasProject[]>([])
  const [boards, setBoards] = useState<BoardSummary[]>([])
  const [board, setBoard] = useState<Board | null>(null)
  const [boardsDir, setBoardsDir] = useState('')
  const [loading, setLoading] = useState(true)
  const [statusError, setStatusError] = useState('')
  const [renamingBoard, setRenamingBoard] = useState<string>()
  const [renamingProject, setRenamingProject] = useState<string>()

  const [selectedId, setSelectedId] = useState<string>()
  const [editingId, setEditingId] = useState<string>()
  const [autoFocusPromptId, setAutoFocusPromptId] = useState<string>()
  const [archiveOpen, setArchiveOpen] = useState(false)
  const [writtenAt, setWrittenAt] = useState<Record<string, number>>({})
  const [bornAt, setBornAt] = useState<Record<string, number>>({})
  const [busyElements, setBusyElements] = useState<Set<string>>(() => new Set())
  const [undoMap, setUndoMap] = useState<Record<string, string>>({})

  const [contextMenu, setContextMenu] = useState<ActiveContextMenu | null>(null)
  const [linkPicker, setLinkPicker] = useState<ActiveLinkPicker | null>(null)
  const [peekWindows, setPeekWindows] = useState<PeekWindowState[]>([])
  const [aiPrompt, setAiPrompt] = useState<ActiveAiPrompt | null>(null)

  const canvasRef = useRef<FreeCanvasHandle>(null)
  const boardRef = useRef<Board | null>(board)
  boardRef.current = board
  const projectsRef = useRef<CanvasProject[]>(projects)
  projectsRef.current = projects
  const connStateRef = useRef(connState)
  connStateRef.current = connState
  const saveTimer = useRef<number>(0)

  // Persist AI connections in the isolated userData profile.
  useEffect(() => {
    try {
      localStorage.setItem(CONN_STORAGE_KEY, JSON.stringify(connState))
    } catch {
      /* ignore */
    }
  }, [connState])

  // Detect installed local CLI providers passively (never initiates login on startup).
  useEffect(() => {
    if (!agent) return
    void agent
      .detect()
      .then((res) => setProviders(res.providers))
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (connectionsOpen) {
      if (!connModal.current?.open) connModal.current?.showModal()
    } else {
      connModal.current?.close()
    }
  }, [connectionsOpen])

  // Pressing Escape closes the topmost open link window when no transient menu/modal is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (contextMenu || linkPicker || aiPrompt || connectionsOpen || archiveOpen) return
      if ((e.target as HTMLElement)?.closest('input, textarea, [contenteditable="true"]')) return
      setPeekWindows((old) => {
        if (!old.length) return old
        const top = old.reduce((a, b) => (b.z > a.z ? b : a), old[0])
        return old.filter((w) => w.id !== top.id)
      })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [contextMenu, linkPicker, aiPrompt, connectionsOpen, archiveOpen])

  const persistProjects = useCallback(async (nextProjects: CanvasProject[]) => {
    setProjects(nextProjects)
    projectsRef.current = nextProjects
    if (!boardStore.available()) return
    try {
      await boardStore.saveProjects(nextProjects)
    } catch (e) {
      setStatusError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  const persistBoardNow = useCallback(async (next: Board) => {
    window.clearTimeout(saveTimer.current)
    if (!boardStore.available()) return
    try {
      await boardStore.save(next)
      setBoards((prev) => {
        const summary: BoardSummary = {
          id: next.id,
          projectId: next.projectId,
          name: next.name,
          updatedAt: next.updatedAt,
          elementCount: next.elements.filter((e) => !e.archived).length,
          codebasePath: next.codebasePath,
        }
        const exists = prev.some((b) => b.id === next.id)
        const list = exists ? prev.map((b) => (b.id === next.id ? summary : b)) : [summary, ...prev]
        return list.sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name))
      })
      setStatusError('')
    } catch (e) {
      setStatusError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  const scheduleBoardSave = useCallback(
    (next: Board, immediate = false) => {
      if (!boardStore.available()) return
      if (immediate) {
        void persistBoardNow(next)
        return
      }
      window.clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(() => {
        void persistBoardNow(next)
      }, 240)
    },
    [persistBoardNow],
  )

  // Initial load from isolated test folder; seeds Life project + Toddler Stage board on first run.
  useEffect(() => {
    let cancelled = false
    async function init() {
      try {
        if (!boardStore.available()) {
          const lifeProject = createLifeProject()
          const seeded = createToddlerStageBoard()
          if (!cancelled) {
            setProjects([lifeProject])
            setBoard(seeded)
            setBoards([
              {
                id: seeded.id,
                projectId: lifeProject.id,
                name: seeded.name,
                updatedAt: seeded.updatedAt,
                elementCount: seeded.elements.length,
              },
            ])
            setLoading(false)
          }
          return
        }

        const listed = await boardStore.list()
        if (cancelled) return
        setBoardsDir(listed.boardsDir)

        let projectList: CanvasProject[] = Array.isArray(listed.projects) ? [...listed.projects] : []
        let summaries: BoardSummary[] = [...listed.boards]
        let loaded: Board | null = null

        if (!summaries.length) {
          if (listed.noSeed) {
            const p: CanvasProject = {
              id: 'project-1',
              name: 'Project 1',
              color: 'indigo',
              collapsed: false,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            }
            projectList = [p]
            loaded = createBlankBoard('Board 1', 'board-1', p.id)
          } else {
            const lifePath = listed.lifeCodebase || LIFE_CODEBASE_DEFAULT
            const hasLife = await boardStore.pathExists(lifePath).catch(() => false)
            const lifeCodebase = hasLife ? lifePath : undefined
            const lifeProject = createLifeProject(lifeCodebase)
            projectList = [lifeProject]
            loaded = createToddlerStageBoard(lifeCodebase)
          }
          await boardStore.saveProjects(projectList)
          await boardStore.save(loaded)
          summaries = [
            {
              id: loaded.id,
              projectId: loaded.projectId,
              name: loaded.name,
              updatedAt: loaded.updatedAt,
              elementCount: loaded.elements.length,
              codebasePath: loaded.codebasePath,
            },
          ]
        } else {
          // Migrate legacy flat boards (created before projects existed) cleanly into projects.
          let projectsDirty = false
          if (!projectList.length) {
            const lifeSummary = summaries.find((b) => b.id === 'life-toddler-stage')
            const defaultProject: CanvasProject = lifeSummary
              ? createLifeProject(lifeSummary.codebasePath)
              : {
                  id: 'general',
                  name: 'Workspace',
                  color: 'indigo',
                  codebasePath: summaries[0]?.codebasePath,
                  collapsed: false,
                  createdAt: Date.now(),
                  updatedAt: Date.now(),
                }
            projectList = [defaultProject]
            projectsDirty = true
          }

          const fallbackProjectId = projectList[0].id
          for (const s of summaries) {
            if (!s.projectId || !projectList.some((p) => p.id === s.projectId)) {
              s.projectId = fallbackProjectId
              const full = await boardStore.read(s.id)
              if (full) {
                const cleanedName =
                  s.id === 'life-toddler-stage' && full.name === 'Life — Toddler Stage' ? 'Toddler Stage' : full.name
                s.name = cleanedName
                await boardStore.save({ ...full, projectId: fallbackProjectId, name: cleanedName })
              }
            }
          }
          if (projectsDirty) await boardStore.saveProjects(projectList)

          let wantedId = ''
          try {
            wantedId = localStorage.getItem(ACTIVE_BOARD_KEY) || ''
          } catch {
            /* ignore */
          }
          const targetId = summaries.some((b) => b.id === wantedId) ? wantedId : summaries[0].id
          const rawLoaded = await boardStore.read(targetId)
          loaded = rawLoaded ? normalizeBoard(rawLoaded) : null
        }

        if (!cancelled && loaded) {
          setProjects(projectList)
          setBoards(summaries)
          setBoard(loaded)
          setLoading(false)
          try {
            localStorage.setItem(ACTIVE_BOARD_KEY, loaded.id)
          } catch {
            /* ignore */
          }
        }
      } catch (e) {
        if (!cancelled) {
          setStatusError(e instanceof Error ? e.message : String(e))
          setLoading(false)
        }
      }
    }
    void init()
    return () => {
      cancelled = true
      window.clearTimeout(saveTimer.current)
    }
  }, [])

  const mutateBoard = useCallback(
    (fn: (cur: Board) => Board, immediate = false) => {
      setBoard((cur) => {
        if (!cur) return cur
        const next = { ...fn(cur), updatedAt: Date.now() }
        boardRef.current = next
        scheduleBoardSave(next, immediate)
        return next
      })
    },
    [scheduleBoardSave],
  )

  const openBoard = async (id: string) => {
    if (!boardStore.available() || board?.id === id) return
    if (boardRef.current) await persistBoardNow(boardRef.current)
    const rawNext = await boardStore.read(id)
    if (!rawNext) return
    const next = normalizeBoard(rawNext)
    setBoard(next)
    setSelectedId(undefined)
    setEditingId(undefined)
    setAutoFocusPromptId(undefined)
    setArchiveOpen(false)
    setPeekWindows([])
    setLinkPicker(null)
    setAiPrompt(null)
    setContextMenu(null)
    setUndoMap({})
    try {
      localStorage.setItem(ACTIVE_BOARD_KEY, next.id)
    } catch {
      /* ignore */
    }
  }

  const createProject = async () => {
    if (boardRef.current) await persistBoardNow(boardRef.current)
    let n = 1
    while (projectsRef.current.some((p) => p.name === `Project ${n}`)) n++
    const now = Date.now()
    const id = uniqueElementId(
      `Project ${n}`,
      projectsRef.current.map((p) => p.id),
    )
    const color = PROJECT_COLORS[projectsRef.current.length % PROJECT_COLORS.length]
    const project: CanvasProject = {
      id,
      name: `Project ${n}`,
      color,
      collapsed: false,
      createdAt: now,
      updatedAt: now,
    }
    const firstBoard = createBlankBoard('Board 1', `${slugify(id)}-board-1`, project.id)
    await persistProjects([...projectsRef.current, project])
    if (boardStore.available()) await boardStore.save(firstBoard)
    setBoard(firstBoard)
    setBoards((prev) => [
      {
        id: firstBoard.id,
        projectId: project.id,
        name: firstBoard.name,
        updatedAt: firstBoard.updatedAt,
        elementCount: firstBoard.elements.length,
      },
      ...prev,
    ])
    setSelectedId(firstBoard.elements[0]?.id)
    setEditingId(undefined)
    setPeekWindows([])
    setRenamingProject(project.id)
    try {
      localStorage.setItem(ACTIVE_BOARD_KEY, firstBoard.id)
    } catch {
      /* ignore */
    }
  }

  const createBoardInProject = async (projectId: string) => {
    if (boardRef.current) await persistBoardNow(boardRef.current)
    const proj = projectsRef.current.find((p) => p.id === projectId)
    if (!proj) return
    const existingNames = new Set(boards.filter((b) => b.projectId === projectId).map((b) => b.name))
    let n = 1
    while (existingNames.has(`Board ${n}`)) n++
    const next = createBlankBoard(`Board ${n}`, undefined, projectId, proj.codebasePath)
    if (proj.collapsed) {
      await persistProjects(projectsRef.current.map((p) => (p.id === projectId ? { ...p, collapsed: false } : p)))
    }
    if (boardStore.available()) await boardStore.save(next)
    setBoard(next)
    setBoards((prev) => [
      {
        id: next.id,
        projectId,
        name: next.name,
        updatedAt: next.updatedAt,
        elementCount: next.elements.length,
        codebasePath: next.codebasePath,
      },
      ...prev,
    ])
    setSelectedId(next.elements[0]?.id)
    setEditingId(undefined)
    setPeekWindows([])
    setRenamingBoard(next.id)
    try {
      localStorage.setItem(ACTIVE_BOARD_KEY, next.id)
    } catch {
      /* ignore */
    }
  }

  const deleteBoard = async (id: string) => {
    if (boards.length <= 1) return
    if (boardStore.available()) await boardStore.delete(id)
    const remaining = boards.filter((b) => b.id !== id)
    setBoards(remaining)
    if (board?.id === id && remaining.length) {
      const next = boardStore.available() ? await boardStore.read(remaining[0].id) : null
      if (next) {
        setBoard(next)
        setPeekWindows([])
      }
    }
  }

  const toggleProjectCollapsed = (projectId: string) => {
    const next = projectsRef.current.map((p) => (p.id === projectId ? { ...p, collapsed: !p.collapsed } : p))
    void persistProjects(next)
  }

  const pickProjectCodebase = async (projectId: string) => {
    if (!boardStore.available()) return
    const chosen = await boardStore.pickCodebase()
    if (!chosen) return
    const nextProjects = projectsRef.current.map((p) =>
      p.id === projectId ? { ...p, codebasePath: chosen, updatedAt: Date.now() } : p,
    )
    await persistProjects(nextProjects)
    if (boardRef.current?.projectId === projectId) {
      mutateBoard((cur) => ({ ...cur, codebasePath: chosen }), true)
    }
  }

  const deleteProject = async (projectId: string) => {
    const proj = projectsRef.current.find((p) => p.id === projectId)
    if (!proj || projectsRef.current.length <= 1) return
    const fallbackId = projectsRef.current.find((p) => p.id !== projectId)!.id
    const doomed = boards.filter((b) => (b.projectId || projectsRef.current[0]?.id) === projectId)
    const what = doomed.length ? ` and its ${doomed.length} ${doomed.length === 1 ? 'board' : 'boards'}` : ''
    if (!window.confirm(`Delete project "${proj.name}"${what}? This cannot be undone.`)) return

    if (boardStore.available()) {
      for (const b of doomed) await boardStore.delete(b.id)
    }
    const doomedIds = new Set(doomed.map((b) => b.id))
    let remaining = boards.filter((b) => !doomedIds.has(b.id))
    await persistProjects(projectsRef.current.filter((p) => p.id !== projectId))

    if (!board || !doomedIds.has(board.id)) {
      setBoards(remaining)
      return
    }
    // The open board went away: open another, or start a blank one so the canvas is never empty.
    let next = remaining.length && boardStore.available() ? await boardStore.read(remaining[0].id) : null
    if (!next) {
      const fallback = projectsRef.current.find((p) => p.id === fallbackId)
      next = createBlankBoard('Board 1', undefined, fallbackId, fallback?.codebasePath)
      if (boardStore.available()) await boardStore.save(next)
      remaining = [
        {
          id: next.id,
          projectId: fallbackId,
          name: next.name,
          updatedAt: next.updatedAt,
          elementCount: next.elements.length,
          codebasePath: next.codebasePath,
        },
        ...remaining,
      ]
    }
    setBoards(remaining)
    setBoard(next)
    setSelectedId(undefined)
    setEditingId(undefined)
    setPeekWindows([])
    try {
      localStorage.setItem(ACTIVE_BOARD_KEY, next.id)
    } catch {
      /* ignore */
    }
  }

  const openProjectMenu = (e: ReactMouseEvent, proj: CanvasProject) => {
    e.preventDefault()
    e.stopPropagation()
    setLinkPicker(null)
    setAiPrompt(null)
    const items: ContextMenuItem[] = []
    if (proj.codebasePath) {
      items.push({
        id: 'open-folder',
        label: 'Open folder',
        hint: folderBaseName(proj.codebasePath),
        icon: <FolderOpen size={14} />,
        onSelect: () => {
          void boardStore.openFolder(proj.codebasePath!).catch((err: unknown) => {
            setStatusError(err instanceof Error ? err.message : String(err))
          })
        },
      })
    }
    items.push({
      id: 'set-folder',
      label: proj.codebasePath ? 'Change folder…' : 'Set folder…',
      icon: <FolderCog size={14} />,
      onSelect: () => void pickProjectCodebase(proj.id),
    })
    items.push({
      id: 'rename-project',
      label: 'Rename',
      icon: <Pencil size={14} />,
      onSelect: () => setRenamingProject(proj.id),
    })
    if (projectsRef.current.length > 1) {
      items.push({
        id: 'delete-project',
        label: 'Delete project',
        icon: <Trash2 size={14} />,
        danger: true,
        dividerBefore: true,
        onSelect: () => void deleteProject(proj.id),
      })
    }
    setContextMenu({ x: e.clientX, y: e.clientY, items })
  }

  // ─── Derived graph & active codebase ─────────────────────────────────────

  // Boards of a project with a code folder live in <folder>/.codeboard (ignored by Git).
  const storageLabel = useMemo(() => {
    const repo = projects.find((p) => p.id === board?.projectId)?.codebasePath
    if (repo) {
      return { short: `${folderBaseName(repo)}/.codeboard`, full: `${repo}/.codeboard (not tracked by Git)` }
    }
    return { short: `${folderBaseName(boardsDir.replace(/\/boards$/, ''))}/boards`, full: boardsDir }
  }, [projects, board?.projectId, boardsDir])

  const activeProject = useMemo(
    () => projects.find((p) => p.id === board?.projectId) ?? projects[0],
    [projects, board?.projectId],
  )
  const effectiveCodebasePath = activeProject?.codebasePath || board?.codebasePath

  const elements = board?.elements ?? []
  const activeElements = useMemo(() => elements.filter((e) => !e.archived), [elements])
  const archivedElements = useMemo(
    () => elements.filter((e) => e.archived).sort((a, b) => (b.archivedAt ?? b.updatedAt) - (a.archivedAt ?? a.updatedAt)),
    [elements],
  )
  const elementsById = useMemo(() => new Map(elements.map((e) => [e.id, e])), [elements])
  const graph = useMemo(() => computeBoardGraph(elements), [elements])
  const allRelationships = useMemo(() => collectBoardRelationships(elements), [elements])

  // ─── Connection management ───────────────────────────────────────────────

  async function connectProvider(conn: Connection) {
    if (!agent || setupId.current) return
    setupId.current = conn.id
    setConnectionError('')
    setConnecting(conn.name)
    try {
      const status = await agent.connect(conn)
      if (setupId.current !== conn.id) return
      if (!conn.command?.trim()) {
        setProviders((old) =>
          old.some((p) => p.id === status.id) ? old.map((p) => (p.id === status.id ? status : p)) : [...old, status],
        )
      }
      const saved = connStateRef.current.connections.find((c) => c.id === conn.id)
      const selected = saved ? reconcileConnections([saved], [status])[0] : conn
      const ready = { ...selected, model: selected.model || status.defaultModel, catalog: status.modelOptions }
      setConnState((old) => ({
        activeConnection: ready.id,
        connections: old.connections.some((c) => c.id === ready.id)
          ? old.connections.map((c) => (c.id === ready.id ? ready : c))
          : [...old.connections, ready],
      }))
      setConnectionsOpen(false)
    } catch (error) {
      if (setupId.current === conn.id) setConnectionError(error instanceof Error ? error.message : String(error))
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

  const activeConn = activeConnectionOf(connState)

  // ─── Floating Movable Link Windows ───────────────────────────────────────

  const openPeekWindow = useCallback(
    (opts: {
      sourceElementId: string
      anchorIndex?: number
      label: string
      targetId?: string
      relationship?: string
      qaIds: string[]
      rect: DOMRect
    }) => {
      setContextMenu(null)
      setLinkPicker(null)
      setAiPrompt(null)
      setPeekWindows((prev) => {
        const topZ = prev.reduce((m, w) => Math.max(m, w.z), 0)
        // If a window for the same target/qa link is already open, focus & refresh it instead of duplicating.
        const qaKey = [...opts.qaIds].sort().join(',')
        const existing = prev.find(
          (w) =>
            (opts.targetId && w.targetId === opts.targetId && [...w.qaIds].sort().join(',') === qaKey) ||
            (!opts.targetId && qaKey && [...w.qaIds].sort().join(',') === qaKey),
        )
        if (existing) {
          return prev.map((w) =>
            w.id === existing.id
              ? {
                  ...w,
                  sourceElementId: opts.sourceElementId,
                  anchorIndex: opts.anchorIndex,
                  relationship: opts.relationship ?? w.relationship,
                  qaIds: opts.qaIds,
                  z: topZ + 1,
                }
              : w,
          )
        }

        const width = 430
        const pos = clampWindowPosition(
          { x: opts.rect.left, y: opts.rect.top, width: opts.rect.width, height: opts.rect.height },
          width,
          360,
          'beside',
        )
        // Gently cascade if another open window sits at nearly the same top-left coordinate.
        let x = pos.left
        let y = pos.top
        for (let step = 0; step < 8; step++) {
          const overlaps = prev.some((w) => Math.abs(w.x - x) < 22 && Math.abs(w.y - y) < 22)
          if (!overlaps) break
          x = Math.min(window.innerWidth - width - 16, x + 28)
          y = Math.min(window.innerHeight - 160, y + 28)
        }
        const win: PeekWindowState = {
          id: 'win-' + crypto.randomUUID().slice(0, 8),
          sourceElementId: opts.sourceElementId,
          anchorIndex: opts.anchorIndex,
          label: opts.label,
          targetId: opts.targetId,
          relationship: opts.relationship,
          qaIds: opts.qaIds,
          x,
          y,
          width,
          z: topZ + 1,
        }
        return [...prev, win]
      })
    },
    [],
  )

  const focusWindow = useCallback((id: string) => {
    setPeekWindows((prev) => {
      const topZ = prev.reduce((m, w) => Math.max(m, w.z), 0)
      const target = prev.find((w) => w.id === id)
      if (!target || target.z === topZ) return prev
      return prev.map((w) => (w.id === id ? { ...w, z: topZ + 1 } : w))
    })
  }, [])

  const moveWindow = useCallback((id: string, x: number, y: number) => {
    setPeekWindows((prev) => prev.map((w) => (w.id === id ? { ...w, x, y } : w)))
  }, [])

  const resizeWindow = useCallback((id: string, width: number) => {
    setPeekWindows((prev) => prev.map((w) => (w.id === id ? { ...w, width } : w)))
  }, [])

  const closeWindow = useCallback((id: string) => {
    setPeekWindows((prev) => prev.filter((w) => w.id !== id))
  }, [])

  // ─── Element CRUD & canvas operations ────────────────────────────────────

  const maxZ = () => Math.max(1, ...((boardRef.current?.elements ?? []).map((e) => e.z ?? 1)))

  const bringToFront = useCallback(
    (id: string) => {
      mutateBoard((cur) => {
        const top = Math.max(1, ...cur.elements.map((e) => e.z ?? 1))
        const target = cur.elements.find((e) => e.id === id)
        if (!target || (target.z ?? 1) === top) return cur
        return {
          ...cur,
          elements: cur.elements.map((e) => (e.id === id ? { ...e, z: top + 1 } : e)),
        }
      })
    },
    [mutateBoard],
  )

  const moveElement = useCallback(
    (id: string, x: number, y: number, commit: boolean) => {
      mutateBoard(
        (cur) => ({
          ...cur,
          elements: cur.elements.map((e) => (e.id === id ? { ...e, x, y } : e)),
        }),
        commit,
      )
    },
    [mutateBoard],
  )

  const resizeElement = useCallback(
    (id: string, width: number, commit: boolean) => {
      mutateBoard(
        (cur) => ({
          ...cur,
          elements: cur.elements.map((e) => (e.id === id ? { ...e, width } : e)),
        }),
        commit,
      )
    },
    [mutateBoard],
  )

  const updateElement = useCallback(
    (id: string, patch: Partial<Pick<CanvasElement, 'title' | 'body' | 'kind'>>) => {
      mutateBoard((cur) => ({
        ...cur,
        elements: cur.elements.map((e) => (e.id === id ? { ...e, ...patch, updatedAt: Date.now() } : e)),
      }))
    },
    [mutateBoard],
  )

  const findFreeSpotNear = useCallback(
    (anchor: { x: number; y: number; width?: number } | undefined, width = 340, approxH = 220, extraOccupied: CanvasElement[] = []) => {
      // Real rendered heights where available, so tall cards (tables, images, charts) are not overlapped.
      const heightOf = (el: CanvasElement) =>
        document.querySelector<HTMLElement>(`article[data-element-id="${CSS.escape(el.id)}"]`)?.offsetHeight ??
        el.height ??
        estimateCardHeight(el.body, el.width)
      const occupied = [...(boardRef.current?.elements.filter((e) => !e.archived) ?? []), ...extraOccupied].map((o) => ({
        x: o.x,
        y: o.y,
        w: o.width,
        h: heightOf(o),
      }))
      const gap = 32
      const collides = (cx: number, cy: number) =>
        occupied.some((o) => cx < o.x + o.w + gap && cx + width + gap > o.x && cy < o.y + o.h + gap && cy + approxH + gap > o.y)
      const prefX = Math.round((anchor?.x ?? 100) + (anchor?.width ?? 360) + 48)
      const prefY = Math.round(anchor?.y ?? 100)
      if (!collides(prefX, prefY)) return { x: prefX, y: prefY }
      // Nearest free spot on a 40px grid, preferring right of and below the anchor.
      const step = 40
      let best: { x: number; y: number } | undefined
      let bestScore = Infinity
      for (let gx = -40; gx <= 60; gx++) {
        for (let gy = -30; gy <= 60; gy++) {
          const dx = gx * step
          const dy = gy * step
          const score = Math.hypot(dx < 0 ? dx * 2.5 : dx, dy < 0 ? dy * 1.6 : dy * 1.1)
          if (score >= bestScore) continue
          const cx = prefX + dx
          const cy = prefY + dy
          if (!collides(cx, cy)) {
            best = { x: cx, y: cy }
            bestScore = score
          }
        }
      }
      return best ?? { x: prefX + 40, y: prefY + 40 }
    },
    [],
  )

  const createElementAt = useCallback(
    (
      x: number,
      y: number,
      kind: ElementKind = 'note',
      opts?: { title?: string; body?: string; focusPrompt?: boolean; startEditing?: boolean },
    ) => {
      const cur = boardRef.current
      if (!cur) return undefined
      const defaultTitle =
        opts?.title || (kind === 'chart' ? 'New Chart' : kind === 'concept' ? 'New Concept' : 'New Card')
      const id = uniqueElementId(
        defaultTitle,
        cur.elements.map((e) => e.id),
      )
      const el: CanvasElement = {
        id,
        title: defaultTitle,
        kind,
        x: Math.round(x),
        y: Math.round(y),
        width: kind === 'chart' ? 520 : 380,
        z: maxZ() + 1,
        body: opts?.body ?? (kind === 'chart' ? CHART_TEMPLATE : ''),
        updatedAt: Date.now(),
      }
      mutateBoard((b) => ({ ...b, elements: [...b.elements, el] }), true)
      setSelectedId(id)
      if (opts?.startEditing) {
        setEditingId(id)
        setAutoFocusPromptId(undefined)
      } else {
        setEditingId(undefined)
        setAutoFocusPromptId(opts?.focusPrompt ? id : undefined)
      }
      return el
    },
    [mutateBoard],
  )

  const permanentlyDeleteElement = useCallback(
    (id: string) => {
      mutateBoard((cur) => {
        const remainingQuestions: Record<string, QuestionThread> = {}
        for (const [qid, q] of Object.entries(cur.questions)) {
          if (q.elementId !== id) remainingQuestions[qid] = q
        }
        return {
          ...cur,
          elements: cur.elements
            .filter((e) => e.id !== id)
            .map((e) => ({ ...e, body: removeElementLinksFromBody(e.body, id) })),
          questions: remainingQuestions,
        }
      }, true)
      if (selectedId === id) setSelectedId(undefined)
      if (editingId === id) setEditingId(undefined)
      setPeekWindows((prev) => prev.filter((w) => w.targetId !== id && w.sourceElementId !== id))
    },
    [mutateBoard, selectedId, editingId],
  )

  const archiveElement = useCallback(
    (id: string) => {
      const target = boardRef.current?.elements.find((e) => e.id === id)
      if (target && isEmptyElement(target)) {
        permanentlyDeleteElement(id)
        if (autoFocusPromptId === id) setAutoFocusPromptId(undefined)
        return
      }
      const now = Date.now()
      mutateBoard(
        (cur) => ({
          ...cur,
          elements: cur.elements.map((e) =>
            e.id === id ? { ...e, archived: true, archivedAt: now, updatedAt: now } : e,
          ),
        }),
        true,
      )
      if (selectedId === id) setSelectedId(undefined)
      if (editingId === id) setEditingId(undefined)
      if (autoFocusPromptId === id) setAutoFocusPromptId(undefined)
    },
    [mutateBoard, selectedId, editingId, autoFocusPromptId, permanentlyDeleteElement],
  )

  const restoreElement = useCallback(
    (id: string) => {
      const now = Date.now()
      mutateBoard(
        (cur) => {
          const top = Math.max(1, ...cur.elements.map((e) => e.z ?? 1))
          return {
            ...cur,
            elements: cur.elements.map((e) =>
              e.id === id ? { ...e, archived: false, archivedAt: undefined, z: top + 1, updatedAt: now } : e,
            ),
          }
        },
        true,
      )
      setSelectedId(id)
      window.setTimeout(() => canvasRef.current?.jumpTo(id), 40)
    },
    [mutateBoard],
  )

  const undoElementEdit = useCallback(
    (id: string) => {
      const prev = undoMap[id]
      if (prev === undefined) return
      updateElement(id, { body: prev })
      setUndoMap((old) => {
        const next = { ...old }
        delete next[id]
        return next
      })
    },
    [undoMap, updateElement],
  )

  const attachFilesToElement = useCallback(
    async (elementId: string, files: File[]) => {
      const cur = boardRef.current
      if (!cur || !boardStore.available()) return
      const snippets: string[] = []
      for (const f of files) {
        try {
          const bytes = new Uint8Array(await f.arrayBuffer())
          const { filename } = await boardStore.attachAsset(cur.id, f.name, bytes)
          const label = f.name.replace(/\.[^.]+$/, '')
          if (/\.html?$/i.test(filename)) {
            snippets.push(
              `<div data-type="live-widget" data-asset="${escapeAttr(filename)}" data-title="${escapeAttr(label)}" data-height="260"></div>`,
            )
          } else if (/\.(mp4|webm|mov|m4v|ogv)$/i.test(filename)) {
            snippets.push(
              `<div data-type="canvas-video" data-src="${escapeAttr(filename)}" data-title="${escapeAttr(label)}"></div>`,
            )
          } else {
            snippets.push(`<img src="${escapeAttr(filename)}" alt="${escapeAttr(label)}" />`)
          }
        } catch (e) {
          setStatusError(e instanceof Error ? e.message : String(e))
        }
      }
      if (!snippets.length) return
      mutateBoard(
        (b) => ({
          ...b,
          elements: b.elements.map((el) =>
            el.id === elementId
              ? {
                  ...el,
                  body: (ensureHtmlBody(el.body).trimEnd() ? ensureHtmlBody(el.body).trimEnd() + '\n' : '') + snippets.join('\n'),
                  updatedAt: Date.now(),
                }
              : el,
          ),
        }),
        true,
      )
    },
    [mutateBoard],
  )

  // ─── Inline Link & AI Question / Edit Actions ────────────────────────────

  const openLinkPicker = (req: ActiveLinkPicker) => {
    setAiPrompt(null)
    setLinkPicker(req)
  }

  const openAiPromptBox = (req: ActiveAiPrompt) => {
    setLinkPicker(null)
    setAiPrompt(req)
  }

  const applyLinkToSelection = (
    elementId: string,
    selection: SelectionTarget,
    targetId: string,
    relationship: string,
  ) => {
    mutateBoard(
      (cur) => ({
        ...cur,
        elements: cur.elements.map((el) => {
          if (el.id !== elementId) return el
          const res = mutateSelectionLink(el.body, selection, { targetId, relationship })
          return res.matched ? { ...el, body: res.body, updatedAt: Date.now() } : el
        }),
      }),
      true,
    )
    setLinkPicker(null)
    window.getSelection()?.removeAllRanges()
  }

  const createAndLinkElement = (
    sourceElementId: string,
    selection: SelectionTarget,
    newTitle: string,
    relationship: string,
  ) => {
    const cur = boardRef.current
    if (!cur) return
    const src = cur.elements.find((e) => e.id === sourceElementId)
    const id = uniqueElementId(
      newTitle,
      cur.elements.map((e) => e.id),
    )
    const width = 360
    const { x, y } = findFreeSpotNear(src, width, 220)
    const newEl: CanvasElement = {
      id,
      title: newTitle.trim() || 'New Element',
      kind: 'note',
      x,
      y,
      width,
      z: maxZ() + 1,
      body: '',
      updatedAt: Date.now(),
    }
    mutateBoard(
      (b) => ({
        ...b,
        elements: [
          ...b.elements.map((el) => {
            if (el.id !== sourceElementId) return el
            const res = mutateSelectionLink(el.body, selection, { targetId: id, relationship })
            return res.matched ? { ...el, body: res.body, updatedAt: Date.now() } : el
          }),
          newEl,
        ],
      }),
      true,
    )
    setLinkPicker(null)
    window.getSelection()?.removeAllRanges()
    return newEl
  }

  const unlinkAnchor = (elementId: string, anchorIndex: number, winId?: string) => {
    mutateBoard(
      (cur) => ({
        ...cur,
        elements: cur.elements.map((el) => {
          if (el.id !== elementId) return el
          const res = mutateSelectionLink(
            el.body,
            { mode: 'anchor', anchorIndex, text: '' },
            { clearElementLink: true },
          )
          return res.matched ? { ...el, body: res.body, updatedAt: Date.now() } : el
        }),
      }),
      true,
    )
    if (winId) closeWindow(winId)
  }

  const removeQuestion = (qaId: string) => {
    mutateBoard(
      (cur) => {
        const nextQuestions = { ...cur.questions }
        delete nextQuestions[qaId]
        return {
          ...cur,
          elements: cur.elements.map((el) => ({ ...el, body: removeQuestionFromBody(el.body, qaId) })),
          questions: nextQuestions,
        }
      },
      true,
    )
    setPeekWindows((prev) =>
      prev
        .map((w) => ({ ...w, qaIds: w.qaIds.filter((id) => id !== qaId) }))
        .filter((w) => Boolean(w.targetId) || w.qaIds.length > 0),
    )
  }

  const submitAiQuestion = async ({
    elementId,
    selection,
    selectedText,
    anchorRect,
    questionText,
  }: {
    elementId: string
    selection?: SelectionTarget
    selectedText?: string
    anchorRect: DOMRect
    questionText: string
  }) => {
    const conn = activeConnectionOf(connStateRef.current)
    const curBoard = boardRef.current
    if (!conn || !curBoard) return
    const el = curBoard.elements.find((e) => e.id === elementId)
    if (!el) return

    const qaId = 'qa-' + crypto.randomUUID().slice(0, 8)
    const now = Date.now()
    const cleanQuote = selectedText?.trim() || questionText.slice(0, 48)
    const newThread: QuestionThread = {
      id: qaId,
      elementId,
      selectedText: cleanQuote,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      messages: [{ role: 'user', text: questionText, at: now }],
    }

    let linkedTargetId: string | undefined
    let linkedRelationship: string | undefined
    let linkedQaIds: string[] = [qaId]
    let linkedAnchorIndex: number | undefined

    mutateBoard((b) => {
      const updatedElements = b.elements.map((item) => {
        if (item.id !== elementId) return item
        if (selection) {
          const res = mutateSelectionLink(item.body, selection, { addQaId: qaId })
          if (res.matched) {
            const links = findInlineLinks(res.body)
            const hit = links.find((l) => l.parsed.qaIds.includes(qaId))
            if (hit) {
              linkedTargetId = hit.parsed.targetId
              linkedRelationship = hit.parsed.relationship
              linkedQaIds = hit.parsed.qaIds
              linkedAnchorIndex = hit.index
            }
            return { ...item, body: res.body, updatedAt: now }
          }
        }
        const snippetLabel = questionText.length > 52 ? questionText.slice(0, 52) + '…' : questionText
        const qaBlock = `<blockquote><p>${formatHtmlCanvasLink(escapeHtml(snippetLabel), { qaIds: [qaId] })}</p></blockquote>`
        const curHtml = ensureHtmlBody(item.body).trimEnd()
        const appended = (curHtml ? curHtml + '\n' : '') + qaBlock
        return { ...item, body: appended, updatedAt: now }
      })
      return {
        ...b,
        elements: updatedElements,
        questions: { ...b.questions, [qaId]: newThread },
      }
    }, true)

    setAiPrompt(null)
    window.getSelection()?.removeAllRanges()
    openPeekWindow({
      sourceElementId: elementId,
      anchorIndex: linkedAnchorIndex,
      label: cleanQuote,
      targetId: linkedTargetId,
      relationship: linkedRelationship,
      qaIds: linkedQaIds,
      rect: anchorRect,
    })

    try {
      const latestBoard = {
        ...(boardRef.current ?? curBoard),
        codebasePath: effectiveCodebasePath,
      }
      const latestEl = latestBoard.elements.find((e) => e.id === elementId) ?? el
      const answer = await runCanvasQuestion({
        connection: conn,
        board: latestBoard,
        element: latestEl,
        graph: computeBoardGraph(latestBoard.elements),
        selectedText: selectedText?.trim(),
        question: questionText,
      })
      mutateBoard((b) => {
        const existing = b.questions[qaId]
        if (!existing) return b
        return {
          ...b,
          questions: {
            ...b.questions,
            [qaId]: {
              ...existing,
              status: 'answered',
              updatedAt: Date.now(),
              messages: [...existing.messages, { role: 'assistant', text: answer, at: Date.now() }],
            },
          },
        }
      }, true)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      mutateBoard((b) => {
        const existing = b.questions[qaId]
        if (!existing) return b
        return {
          ...b,
          questions: {
            ...b.questions,
            [qaId]: { ...existing, status: 'error', error: msg, updatedAt: Date.now() },
          },
        }
      }, true)
    }
  }

  const askFollowUp = async (qaId: string, questionText: string) => {
    const conn = activeConnectionOf(connStateRef.current)
    const curBoard = boardRef.current
    if (!conn || !curBoard) return
    const thread = curBoard.questions[qaId]
    if (!thread) return
    const el = curBoard.elements.find((e) => e.id === thread.elementId)
    if (!el) return

    const prevHistory = thread.messages
    mutateBoard((b) => {
      const existing = b.questions[qaId]
      if (!existing) return b
      return {
        ...b,
        questions: {
          ...b.questions,
          [qaId]: {
            ...existing,
            status: 'pending',
            error: undefined,
            updatedAt: Date.now(),
            messages: [...existing.messages, { role: 'user', text: questionText, at: Date.now() }],
          },
        },
      }
    }, true)

    try {
      const answer = await runCanvasQuestion({
        connection: conn,
        board: { ...curBoard, codebasePath: effectiveCodebasePath },
        element: el,
        graph: computeBoardGraph(curBoard.elements),
        selectedText: thread.selectedText,
        history: prevHistory,
        question: questionText,
      })
      mutateBoard((b) => {
        const existing = b.questions[qaId]
        if (!existing) return b
        return {
          ...b,
          questions: {
            ...b.questions,
            [qaId]: {
              ...existing,
              status: 'answered',
              updatedAt: Date.now(),
              messages: [...existing.messages, { role: 'assistant', text: answer, at: Date.now() }],
            },
          },
        }
      }, true)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      mutateBoard((b) => {
        const existing = b.questions[qaId]
        if (!existing) return b
        return {
          ...b,
          questions: {
            ...b.questions,
            [qaId]: { ...existing, status: 'error', error: msg, updatedAt: Date.now() },
          },
        }
      }, true)
    }
  }

  /** A question typed in a card's AI bar: answer it in that card's prompt history, leaving the card unchanged. */
  const submitCardQuestion = async (elementId: string, question: string) => {
    const conn = activeConnectionOf(connStateRef.current)
    const curBoard = boardRef.current
    if (!conn || !curBoard) return
    const el = curBoard.elements.find((e) => e.id === elementId)
    if (!el) return

    setAutoFocusPromptId(undefined)
    setBusyElements((old) => new Set(old).add(elementId))
    const promptId = 'pr-' + crypto.randomUUID().slice(0, 8)
    const setEntry = (patch: Partial<CardPromptEntry>, add?: CardPromptEntry) =>
      mutateBoard(
        (b) => ({
          ...b,
          elements: b.elements.map((item) => {
            if (item.id !== elementId) return item
            const history = add ? [...(item.promptHistory ?? []), add] : item.promptHistory ?? []
            return { ...item, promptHistory: history.map((p) => (p.id === promptId ? { ...p, ...patch } : p)) }
          }),
        }),
        true,
      )

    setEntry({}, { id: promptId, prompt: question, summary: 'Thinking…', intent: 'question', status: 'pending', at: Date.now() })
    try {
      const latestBoard = { ...(boardRef.current ?? curBoard), codebasePath: effectiveCodebasePath }
      const latestEl = latestBoard.elements.find((e) => e.id === elementId) ?? el
      const answer = await runCanvasQuestion({
        connection: conn,
        board: latestBoard,
        element: latestEl,
        graph: computeBoardGraph(latestBoard.elements),
        question,
      })
      const firstLine = answer.replace(/[#*_`>]/g, '').split('\n').find((l) => l.trim())?.trim() || 'Answered'
      setEntry({ status: 'done', answer, summary: firstLine.length > 140 ? firstLine.slice(0, 140) + '…' : firstLine })
      setStatusError('')
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setStatusError(msg)
      setEntry({ status: 'error', error: msg, summary: 'Failed' })
    } finally {
      setBusyElements((old) => {
        const next = new Set(old)
        next.delete(elementId)
        return next
      })
    }
  }

  const submitCardPrompt = async ({
    elementId,
    selectedText,
    instruction,
    isNewCard,
    elementOverride,
  }: {
    elementId: string
    selectedText?: string
    instruction: string
    isNewCard?: boolean
    elementOverride?: CanvasElement
  }) => {
    const conn = activeConnectionOf(connStateRef.current)
    const curBoard = boardRef.current
    if (!conn || !curBoard) return
    const el = curBoard.elements.find((e) => e.id === elementId) ?? elementOverride
    if (!el) return

    setAiPrompt(null)
    setAutoFocusPromptId(undefined)
    window.getSelection()?.removeAllRanges()
    setBusyElements((old) => new Set(old).add(elementId))

    const previousBody = el.body
    const promptId = 'pr-' + crypto.randomUUID().slice(0, 8)
    const now = Date.now()
    const pendingEntry: CardPromptEntry = {
      id: promptId,
      prompt: instruction,
      summary: 'Working…',
      previousBody,
      status: 'pending',
      at: now,
    }
    const looksBrandNew = isNewCard ?? (!el.body.trim() && /^(New Card|New Note|New Chart)$/i.test(el.title))

    mutateBoard(
      (b) => ({
        ...b,
        elements: b.elements.map((item) =>
          item.id === elementId
            ? { ...item, promptHistory: [...(item.promptHistory ?? []), pendingEntry] }
            : item,
        ),
      }),
      true,
    )

    try {
      const latestBoard = { ...(boardRef.current ?? curBoard), codebasePath: effectiveCodebasePath }
      const latestEl = latestBoard.elements.find((e) => e.id === elementId) ?? el
      const result = await runCanvasBoardAction({
        connection: conn,
        board: latestBoard,
        element: latestEl,
        graph: computeBoardGraph(latestBoard.elements),
        selectedText,
        instruction,
        isNewCard: looksBrandNew,
      })

      const createdSummary: Array<{ id: string; title: string }> = []
      const updatedSummary: Array<{ id: string; title: string }> = []
      const undoUpdates: Record<string, string> = { [elementId]: previousBody }

      mutateBoard((b) => {
        const usedIds = new Set(b.elements.map((x) => x.id))
        const newlyCreated: CanvasElement[] = []
        const anchorEl = b.elements.find((x) => x.id === elementId) ?? el
        // The anchor is about to get its new body; reserve that height (plus its AI bar) too.
        if (result.body !== undefined) {
          newlyCreated.push({ ...anchorEl, id: `__anchor-${anchorEl.id}`, height: estimateCardHeight(result.body, anchorEl.width) + 90 })
        }
        let topZ = Math.max(1, ...b.elements.map((x) => x.z ?? 1))

        for (const spec of result.createElements ?? []) {
          const id = spec.id && !usedIds.has(spec.id) ? spec.id : uniqueElementId(spec.title, usedIds)
          usedIds.add(id)
          const width = spec.width ?? (spec.kind === 'chart' ? 500 : 350)
          const pos = findFreeSpotNear(anchorEl, width, estimateCardHeight(spec.body, width), newlyCreated)
          const created: CanvasElement = {
            id,
            title: spec.title,
            kind: spec.kind ?? 'note',
            x: pos.x,
            y: pos.y,
            width,
            z: ++topZ,
            body: ensureHtmlBody(spec.body),
            updatedAt: Date.now(),
          }
          newlyCreated.push(created)
          createdSummary.push({ id: created.id, title: created.title })
        }

        const updatesById = new Map((result.updateElements ?? []).map((u) => [u.id, u]))
        const updatedElements = b.elements.map((item) => {
          if (item.id === elementId) {
            const nextBody = result.body !== undefined ? ensureHtmlBody(result.body) : item.body
            const nextTitle = result.title || item.title
            const nextKind = result.kind || item.kind
            const nextWidth = result.width && looksBrandNew ? result.width : item.width
            const linkCount = findInlineLinks(nextBody).filter((l) => Boolean(l.parsed.targetId)).length
            const doneEntry: CardPromptEntry = {
              ...pendingEntry,
              status: 'done',
              summary: result.summary || 'Updated card',
              createdCards: createdSummary.length ? createdSummary : undefined,
              updatedCards: updatedSummary.length ? updatedSummary : undefined,
              linkedCount: linkCount || undefined,
            }
            return {
              ...item,
              title: nextTitle,
              kind: nextKind,
              width: nextWidth,
              body: nextBody,
              promptHistory: (item.promptHistory ?? []).map((p) => (p.id === promptId ? doneEntry : p)),
              updatedAt: Date.now(),
            }
          }
          const patch = updatesById.get(item.id)
          if (patch && !item.archived) {
            undoUpdates[item.id] = item.body
            updatedSummary.push({ id: item.id, title: patch.title || item.title })
            return {
              ...item,
              ...(patch.title ? { title: patch.title } : {}),
              body: ensureHtmlBody(patch.body),
              updatedAt: Date.now(),
            }
          }
          return item
        })

        // Refresh updatedCards on the prompt entry after collecting any sibling updates.
        const finalElements = updatedSummary.length
          ? updatedElements.map((item) =>
              item.id === elementId
                ? {
                    ...item,
                    promptHistory: (item.promptHistory ?? []).map((p) =>
                      p.id === promptId ? { ...p, updatedCards: updatedSummary } : p,
                    ),
                  }
                : item,
            )
          : updatedElements

        return {
          ...b,
          elements: [...finalElements, ...newlyCreated.filter((c) => !c.id.startsWith('__anchor-'))],
        }
      }, true)

      setUndoMap((old) => ({ ...old, ...undoUpdates }))
      // New cards pop in one after another, then write themselves.
      const at = Date.now()
      const stagger = (i: number) => at + i * 230
      setBornAt((old) => ({ ...old, ...Object.fromEntries(createdSummary.map((c, i) => [c.id, stagger(i)])) }))
      setWrittenAt((old) => {
        const next = { ...old }
        if (result.body !== undefined && result.body !== previousBody) next[elementId] = at
        for (const c of updatedSummary) next[c.id] = at
        createdSummary.forEach((c, i) => (next[c.id] = stagger(i) + 120))
        return next
      })
      setStatusError('')
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setStatusError(msg)
      mutateBoard(
        (b) => ({
          ...b,
          elements: b.elements.map((item) =>
            item.id === elementId
              ? {
                  ...item,
                  promptHistory: (item.promptHistory ?? []).map((p) =>
                    p.id === promptId ? { ...p, status: 'error', error: msg, summary: 'Failed' } : p,
                  ),
                }
              : item,
          ),
        }),
        true,
      )
    } finally {
      setBusyElements((old) => {
        const next = new Set(old)
        next.delete(elementId)
        return next
      })
    }
  }

  const developSelectionIntoElement = (sourceElementId: string, selection: SelectionTarget) => {
    const src = boardRef.current?.elements.find((e) => e.id === sourceElementId)
    const cleanTitle = selection.text.trim().slice(0, 64) || 'New Element'
    const created = createAndLinkElement(sourceElementId, selection, cleanTitle, 'part of')
    if (!created) return
    setSelectedId(created.id)
    // Follow the new card so it is on screen while the AI fills it in.
    window.setTimeout(() => canvasRef.current?.jumpTo(created.id), 60)
    const conn = activeConnectionOf(connStateRef.current)
    if (conn) {
      void submitCardPrompt({
        elementId: created.id,
        instruction: `Develop a detailed, well-structured card for "${cleanTitle}" based on "${src?.title || 'the parent card'}" and the linked codebase.`,
        isNewCard: true,
        elementOverride: created,
      })
    } else {
      setAutoFocusPromptId(created.id)
    }
  }

  // ─── Context Menu Builders ───────────────────────────────────────────────

  const handleActivateLink = useCallback(
    (act: LinkActivation) => {
      openPeekWindow({
        sourceElementId: act.elementId,
        anchorIndex: act.anchorIndex,
        label: act.label,
        targetId: act.parsed.targetId,
        relationship: act.parsed.relationship,
        qaIds: act.parsed.qaIds,
        rect: act.rect,
      })
    },
    [openPeekWindow],
  )

  const handleElementContextMenu = useCallback(
    (req: ElementContextRequest) => {
      setLinkPicker(null)
      setAiPrompt(null)
      const el = boardRef.current?.elements.find((e) => e.id === req.elementId)
      if (!el) return

      const items: ContextMenuItem[] = []
      const anchorBox = { x: req.rect.left, y: req.rect.top, width: req.rect.width, height: req.rect.height }

      if (req.selection) {
        const sel = req.selection
        const existingAnchor =
          sel.mode === 'anchor' ? findInlineLinks(el.body).find((l) => l.index === sel.anchorIndex) : undefined
        items.push(
          {
            id: 'link',
            label: existingAnchor?.parsed.targetId ? 'Edit element link…' : 'Link to element…',
            hint: 'Blue link',
            icon: <Link2 size={14} className="accent-blue" />,
            onSelect: () =>
              openLinkPicker({
                elementId: el.id,
                selection: sel,
                selectedText: sel.text,
                anchor: anchorBox,
                initialTargetId: existingAnchor?.parsed.targetId,
                initialRelationship: existingAnchor?.parsed.relationship,
              }),
          },
          {
            id: 'develop-ai',
            label: 'Develop into new card (AI)',
            hint: 'Auto-link',
            icon: <Sparkles size={14} className="accent-blue" />,
            onSelect: () => developSelectionIntoElement(el.id, sel),
          },
          {
            id: 'ask-ai',
            label: 'Ask AI…',
            hint: 'Answers or edits',
            icon: <Sparkles size={14} className="accent-violet" />,
            onSelect: () =>
              openAiPromptBox({
                elementId: el.id,
                selection: sel,
                selectedText: sel.text,
                anchor: anchorBox,
              }),
          },
        )
      } else if (req.clickedLink && req.clickedLink.anchorIndex !== undefined) {
        const anchor = findInlineLinks(el.body).find((l) => l.index === req.clickedLink!.anchorIndex)
        if (anchor) {
          items.push({
            id: 'open-peek',
            label: anchor.parsed.targetId ? 'Open preview window' : 'Open AI Q&A window',
            icon: <ArrowUpRight size={14} />,
            onSelect: () =>
              handleActivateLink({
                elementId: el.id,
                anchorIndex: anchor.index,
                label: anchor.label,
                parsed: anchor.parsed,
                rect: req.rect,
              }),
          })
          if (anchor.parsed.targetId && elementsById.has(anchor.parsed.targetId)) {
            items.push({
              id: 'jump-target',
              label: `Jump to ${elementsById.get(anchor.parsed.targetId)!.title}`,
              icon: <ArrowUpRight size={14} className="accent-blue" />,
              onSelect: () => canvasRef.current?.jumpTo(anchor.parsed.targetId!),
            })
          }
          items.push(
            {
              id: 'edit-link',
              label: anchor.parsed.targetId ? 'Edit link & relationship…' : 'Link to element…',
              icon: <Link2 size={14} className="accent-blue" />,
              dividerBefore: true,
              onSelect: () =>
                openLinkPicker({
                  elementId: el.id,
                  selection: { mode: 'anchor', anchorIndex: anchor.index, text: anchor.label },
                  selectedText: anchor.label,
                  anchor: anchorBox,
                  initialTargetId: anchor.parsed.targetId,
                  initialRelationship: anchor.parsed.relationship,
                }),
            },
            {
              id: 'ask-on-link',
              label: 'Ask AI about this…',
              icon: <Sparkles size={14} className="accent-violet" />,
              onSelect: () =>
                openAiPromptBox({
                  elementId: el.id,
                  selection: { mode: 'anchor', anchorIndex: anchor.index, text: anchor.label },
                  selectedText: anchor.label,
                  anchor: anchorBox,
                }),
            },
          )
          if (anchor.parsed.targetId) {
            items.push({
              id: 'unlink',
              label: 'Remove element link',
              icon: <Unlink size={14} />,
              danger: true,
              onSelect: () => unlinkAnchor(el.id, anchor.index),
            })
          }
        }
      }

      items.push(
        {
          id: 'edit-card',
          label: editingId === el.id ? 'Finish editing' : 'Edit in place',
          icon: <Pencil size={14} />,
          dividerBefore: items.length > 0,
          onSelect: () => setEditingId((cur) => (cur === el.id ? undefined : el.id)),
        },
        ...(!req.selection && !req.clickedLink
          ? [
              {
                id: 'ai-card',
                label: 'Ask AI…',
                hint: 'Answers or edits',
                icon: <Sparkles size={14} className="accent-violet" />,
                onSelect: () => {
                  setSelectedId(el.id)
                  setEditingId(undefined)
                  setAutoFocusPromptId(undefined)
                  window.setTimeout(() => setAutoFocusPromptId(el.id), 0)
                },
              },
            ]
          : []),
        {
          id: 'archive-card',
          label: isEmptyElement(el) ? 'Delete empty card' : 'Archive element',
          icon: <Archive size={14} />,
          danger: true,
          dividerBefore: true,
          onSelect: () => archiveElement(el.id),
        },
      )

      setContextMenu({
        x: req.x,
        y: req.y,
        quote: req.selection?.text || req.clickedLink?.label,
        items,
      })
    },
    [elementsById, editingId, handleActivateLink, archiveElement],
  )

  const handleCanvasContextMenu = useCallback(
    (at: { clientX: number; clientY: number; worldX: number; worldY: number }) => {
      setLinkPicker(null)
      setAiPrompt(null)
      setContextMenu({
        x: at.clientX,
        y: at.clientY,
        items: [
          {
            id: 'new-card',
            label: 'New card here',
            icon: <Plus size={14} />,
            onSelect: () => createElementAt(at.worldX, at.worldY, 'note', { focusPrompt: true }),
          },
          {
            id: 'fit-all',
            label: 'Fit all elements',
            icon: <LayoutGrid size={14} />,
            dividerBefore: true,
            onSelect: () => canvasRef.current?.fitAll(),
          },
        ],
      })
    },
    [createElementAt],
  )

  return (
    <div className="shell">
      <aside className="side">
        <div className="rail drag" />
        <div className="brand">
          <span className="brandicon">
            <Terminal size={20} strokeWidth={2.8} />
          </span>
          <span>Codeboard</span>
        </div>

        <div className="navtitle">
          <span>Projects</span>
          <button
            type="button"
            className="iconbtn"
            aria-label="New project"
            title="New project"
            onClick={() => void createProject()}
          >
            <Plus size={15} />
          </button>
        </div>

        <nav className="projects-tree" aria-label="Projects">
          {projects.map((proj) => {
            const projBoards = boards.filter((b) => (b.projectId || projects[0]?.id) === proj.id)
            const collapsed = Boolean(proj.collapsed)
            return (
              <section key={proj.id} className="proj-group" aria-label={proj.name}>
                <div className="proj-head-row">
                  {renamingProject === proj.id ? (
                    <div className="proj-rename-wrap">
                      <span className={`proj-monogram c-${proj.color || 'indigo'}`} aria-hidden="true">
                        {projectInitial(proj.name)}
                      </span>
                      <input
                        autoFocus
                        aria-label="Project name"
                        className="proj-rename-input"
                        defaultValue={proj.name}
                        maxLength={48}
                        onFocus={(e) => e.target.select()}
                        onBlur={(e) => {
                          const clean = e.target.value.trim()
                          setRenamingProject(undefined)
                          if (clean && clean !== proj.name) {
                            void persistProjects(
                              projectsRef.current.map((p) =>
                                p.id === proj.id ? { ...p, name: clean, updatedAt: Date.now() } : p,
                              ),
                            )
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') e.currentTarget.blur()
                          if (e.key === 'Escape') {
                            e.currentTarget.value = proj.name
                            e.currentTarget.blur()
                          }
                        }}
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="proj-head-btn"
                      aria-expanded={!collapsed}
                      title={`${proj.codebasePath ? `Folder: ${proj.codebasePath}\n` : ''}Click to collapse · Double-click to rename · Right-click for folder options`}
                      onClick={() => toggleProjectCollapsed(proj.id)}
                      onContextMenu={(e) => openProjectMenu(e, proj)}
                      onDoubleClick={(e) => {
                        e.stopPropagation()
                        setRenamingProject(proj.id)
                      }}
                    >
                      <span className={`proj-monogram c-${proj.color || 'indigo'}`} aria-hidden="true">
                        {projectInitial(proj.name)}
                      </span>
                      <span className="proj-name">{proj.name}</span>
                      <span className="proj-chevron" aria-hidden="true">
                        {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                      </span>
                    </button>
                  )}

                  <div className="proj-head-actions">
                    <button
                      type="button"
                      className="iconbtn"
                      aria-label={`New board in ${proj.name}`}
                      title={`New board in ${proj.name}`}
                      onClick={() => void createBoardInProject(proj.id)}
                    >
                      <Plus size={14} />
                    </button>
                  </div>
                </div>

                {!collapsed && (
                  <div className="proj-boards" role="list" aria-label={`${proj.name} boards`}>
                    {projBoards.map((b) => {
                      const active = board?.id === b.id
                      const age = formatRelativeAge(b.updatedAt)
                      return (
                        <div key={b.id} role="listitem" className={`board-row-wrap${active ? ' active' : ''}`}>
                          {renamingBoard === b.id ? (
                            <input
                              autoFocus
                              aria-label="Board name"
                              className="board-rename-input"
                              defaultValue={b.name}
                              maxLength={64}
                              onFocus={(e) => e.target.select()}
                              onBlur={(e) => {
                                const clean = e.target.value.trim()
                                setRenamingBoard(undefined)
                                if (clean && board?.id === b.id && clean !== board.name) {
                                  mutateBoard((cur) => ({ ...cur, name: clean }), true)
                                }
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') e.currentTarget.blur()
                                if (e.key === 'Escape') {
                                  e.currentTarget.value = b.name
                                  e.currentTarget.blur()
                                }
                              }}
                            />
                          ) : (
                            <button
                              type="button"
                              className={`board-item${active ? ' active' : ''}`}
                              title="Click to open · Double-click to rename"
                              onDoubleClick={() => {
                                if (active) setRenamingBoard(b.id)
                              }}
                              onClick={() => void openBoard(b.id)}
                            >
                              <span className="board-item-name">{b.name}</span>
                              {active ? (
                                <Check size={14} className="board-item-check" aria-hidden="true" />
                              ) : (
                                age && <span className="board-item-age">{age}</span>
                              )}
                            </button>
                          )}
                          {boards.length > 1 && renamingBoard !== b.id && (
                            <button
                              type="button"
                              className="iconbtn board-del"
                              aria-label={`Delete ${b.name}`}
                              title="Delete board"
                              onClick={() => void deleteBoard(b.id)}
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </div>
                      )
                    })}
                    {!projBoards.length && (
                      <button
                        type="button"
                        className="board-empty-add"
                        onClick={() => void createBoardInProject(proj.id)}
                      >
                        <Plus size={12} /> New board
                      </button>
                    )}
                  </div>
                )}
              </section>
            )
          })}
        </nav>

        <div className="sidefoot">
          {boardsDir && (
            <button
              type="button"
              className="storage-pill"
              title={`Boards are saved in ${storageLabel.full}\nClick to open in Finder`}
              onClick={() => void boardStore.reveal(board?.id)}
            >
              <FolderOpen size={12} />
              <span>{storageLabel.short}</span>
            </button>
          )}
          <ConnectionPanel
            connections={connState.connections}
            activeId={connState.activeConnection}
            providers={providers}
            error={statusError}
            onSelect={(id) => setConnState((old) => ({ ...old, activeConnection: id }))}
            onModelChange={(id, model) =>
              setConnState((old) => ({
                ...old,
                connections: old.connections.map((c) => (c.id === id ? { ...c, model } : c)),
              }))
            }
            onManage={() => {
              setConnectionError('')
              setConnectionsOpen(true)
            }}
          />
        </div>
      </aside>

      <main>
        <div className="dragstrip drag" aria-hidden="true" />
        {loading || !board ? (
          <div className="blank-project">Loading canvas…</div>
        ) : (
          <div className="body">
            <FreeCanvas
              key={board.id}
              ref={canvasRef}
              boardId={board.id}
              elements={activeElements}
              graph={graph}
              elementsById={elementsById}
              questions={board.questions}
              initialViewport={board.viewport}
              selectedId={selectedId}
              writtenAt={writtenAt}
              bornAt={bornAt}
              editingId={editingId}
              autoFocusPromptId={autoFocusPromptId}
              hasConnection={Boolean(activeConn)}
              archivedCount={archivedElements.length}
              archiveOpen={archiveOpen}
              busyElements={busyElements}
              undoMap={undoMap}
              onViewportChange={(vp: ViewportState) => mutateBoard((cur) => ({ ...cur, viewport: vp }))}
              onSelect={(id) => {
                setSelectedId(id)
                if (id !== autoFocusPromptId) setAutoFocusPromptId(undefined)
              }}
              onBringToFront={bringToFront}
              onMoveElement={moveElement}
              onResizeElement={resizeElement}
              onUpdateElement={updateElement}
              onCreateElementAt={(x, y, kind, opts) => createElementAt(x, y, kind, opts)}
              onStartEdit={(id) => {
                setSelectedId(id)
                setEditingId(id)
                setAutoFocusPromptId(undefined)
              }}
              onStopEdit={() => setEditingId(undefined)}
              onArchiveElement={archiveElement}
              onToggleArchive={() => setArchiveOpen((v) => !v)}
              onUndoElement={undoElementEdit}
              onRestoreSnapshot={(id, prevBody) => updateElement(id, { body: prevBody })}
              onSubmitCardPrompt={(id, prompt) =>
                void (classifyPromptIntent(prompt) === 'question'
                  ? submitCardQuestion(id, prompt)
                  : submitCardPrompt({ elementId: id, instruction: prompt }))
              }
              onActivateLink={handleActivateLink}
              onElementContextMenu={handleElementContextMenu}
              onCanvasContextMenu={handleCanvasContextMenu}
              onOpenAiPrompt={(elementId, rect) =>
                openAiPromptBox({
                  elementId,
                  anchor: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
                })
              }
              onOpenExternal={(url) => void openExternalUrl(url)}
              onAttachFiles={(id, files) => void attachFilesToElement(id, files)}
              onPeekElement={(sourceId, targetId, rect, rel) => {
                const target = elementsById.get(targetId)
                openPeekWindow({
                  sourceElementId: sourceId,
                  label: target?.title || targetId,
                  targetId,
                  relationship: rel,
                  qaIds: [],
                  rect,
                })
              }}
              onManageConnections={() => setConnectionsOpen(true)}
            />
            {archiveOpen && archivedElements.length > 0 && (
              <div
                className="archive-drawer"
                role="dialog"
                aria-label="Archived cards"
                onPointerDown={(e) => e.stopPropagation()}
              >
                <div className="popover-head">
                  <span className="popover-title">
                    <Archive size={14} />
                    <span>Archived cards ({archivedElements.length})</span>
                  </span>
                  <button
                    type="button"
                    className="iconbtn"
                    aria-label="Close archive"
                    onClick={() => setArchiveOpen(false)}
                  >
                    <X size={15} />
                  </button>
                </div>
                <div className="archive-list" role="list">
                  {archivedElements.map((el) => (
                    <div key={el.id} role="listitem" className="archive-row">
                      <div className="archive-row-info">
                        <strong>{el.title}</strong>
                        <small>{formatRelativeAge(el.archivedAt ?? el.updatedAt)}</small>
                      </div>
                      <div className="archive-row-actions">
                        <button
                          type="button"
                          className="linkish"
                          aria-label={`Restore ${el.title}`}
                          onClick={() => {
                            restoreElement(el.id)
                            if (archivedElements.length <= 1) setArchiveOpen(false)
                          }}
                        >
                          <ArchiveRestore size={12} /> Restore
                        </button>
                        <button
                          type="button"
                          className="iconbtn danger-hover"
                          title="Delete permanently"
                          aria-label={`Delete ${el.title} permanently`}
                          onClick={() => {
                            permanentlyDeleteElement(el.id)
                            if (archivedElements.length <= 1) setArchiveOpen(false)
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </main>

      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          quote={contextMenu.quote}
          items={contextMenu.items}
          onClose={() => setContextMenu(null)}
        />
      )}

      {linkPicker && board && (
        <LinkPickerPopover
          anchor={linkPicker.anchor}
          selectedText={linkPicker.selectedText}
          sourceElementId={linkPicker.elementId}
          initialTargetId={linkPicker.initialTargetId}
          initialRelationship={linkPicker.initialRelationship}
          elements={activeElements}
          graph={graph}
          relationships={allRelationships}
          onConfirm={(targetId, rel) => applyLinkToSelection(linkPicker.elementId, linkPicker.selection, targetId, rel)}
          onCreateAndLink={(title, rel) =>
            createAndLinkElement(linkPicker.elementId, linkPicker.selection, title, rel)
          }
          onClose={() => setLinkPicker(null)}
        />
      )}

      {board &&
        peekWindows.map((win) => (
          <PeekWindow
            key={win.id}
            boardId={board.id}
            win={win}
            elementsById={elementsById}
            graph={graph}
            questions={board.questions}
            hasConnection={Boolean(activeConn)}
            onFocus={() => focusWindow(win.id)}
            onMove={(x, y) => moveWindow(win.id, x, y)}
            onResize={(w) => resizeWindow(win.id, w)}
            onClose={() => closeWindow(win.id)}
            onJump={(targetId) => {
              closeWindow(win.id)
              canvasRef.current?.jumpTo(targetId)
            }}
            onRestoreArchived={(targetId) => restoreElement(targetId)}
            onUpdateElement={updateElement}
            onNestedActivate={handleActivateLink}
            onAskFollowUp={(qaId, text) => void askFollowUp(qaId, text)}
            onAttachQuestion={(rect) => {
              if (win.anchorIndex === undefined) return
              openAiPromptBox({
                elementId: win.sourceElementId,
                selection: { mode: 'anchor', anchorIndex: win.anchorIndex, text: win.label },
                selectedText: win.label,
                anchor: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
              })
            }}
            onEditLink={(rect) => {
              if (win.anchorIndex === undefined) return
              openLinkPicker({
                elementId: win.sourceElementId,
                selection: { mode: 'anchor', anchorIndex: win.anchorIndex, text: win.label },
                selectedText: win.label,
                anchor: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
                initialTargetId: win.targetId,
                initialRelationship: win.relationship,
              })
            }}
            onUnlink={() => {
              if (win.anchorIndex !== undefined) unlinkAnchor(win.sourceElementId, win.anchorIndex, win.id)
            }}
            onRemoveQuestion={removeQuestion}
            onInsertAnswer={(elId, answerText) => {
              const target = elementsById.get(elId)
              if (!target) return
              const curHtml = ensureHtmlBody(target.body).trimEnd()
              const addHtml = ensureHtmlBody(answerText)
              updateElement(elId, {
                body: (curHtml ? curHtml + '\n' : '') + addHtml,
              })
            }}
            onOpenExternal={(url) => void openExternalUrl(url)}
            onManageConnections={() => setConnectionsOpen(true)}
          />
        ))}

      {aiPrompt && board && (
        <AiPromptPopover
          anchor={aiPrompt.anchor}
          elementTitle={elementsById.get(aiPrompt.elementId)?.title || 'Element'}
          derivedTags={graph.get(aiPrompt.elementId)?.derivedTags ?? []}
          selectedText={aiPrompt.selectedText}
          codebaseName={folderBaseName(effectiveCodebasePath)}
          hasConnection={Boolean(activeConn)}
          onSubmit={(promptText) => {
            const mode = classifyPromptIntent(promptText)
            const rect = new DOMRect(
              aiPrompt.anchor.x,
              aiPrompt.anchor.y,
              aiPrompt.anchor.width ?? 1,
              aiPrompt.anchor.height ?? 1,
            )
            if (mode === 'question' && !aiPrompt.selection) {
              // Whole-card question: answer in the card's AI history instead of pinning a quote.
              setAiPrompt(null)
              setSelectedId(aiPrompt.elementId)
              void submitCardQuestion(aiPrompt.elementId, promptText)
            } else if (mode === 'question') {
              void submitAiQuestion({
                elementId: aiPrompt.elementId,
                selection: aiPrompt.selection,
                selectedText: aiPrompt.selectedText,
                anchorRect: rect,
                questionText: promptText,
              })
            } else {
              void submitCardPrompt({
                elementId: aiPrompt.elementId,
                selectedText: aiPrompt.selectedText,
                instruction: promptText,
              })
            }
          }}
          onManageConnections={() => setConnectionsOpen(true)}
          onClose={() => setAiPrompt(null)}
        />
      )}

      <dialog
        ref={connModal}
        className="modal"
        onCancel={closeConnections}
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            const r = e.currentTarget.getBoundingClientRect()
            if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
              closeConnections()
            }
          }
        }}
        aria-label="Connections"
      >
        {connectionsOpen && (
          <>
            <div className="modalhead">
              <span>Connections</span>
              <button type="button" className="iconbtn" aria-label="Close" onClick={closeConnections}>
                <X size={17} />
              </button>
            </div>
            <ConnectionsModal
              connections={connState.connections}
              activeId={connState.activeConnection}
              providers={providers}
              onSelect={(id) => setConnState((old) => ({ ...old, activeConnection: id }))}
              onAdd={connectProvider}
              connecting={connecting}
              error={connectionError}
              onRemove={(id) =>
                setConnState((old) => {
                  const next = old.connections.filter((c) => c.id !== id)
                  const activeConnection = old.activeConnection === id ? next[0]?.id ?? '' : old.activeConnection
                  return { connections: next, activeConnection }
                })
              }
            />
          </>
        )}
      </dialog>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
