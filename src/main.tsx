import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  LayoutGrid,
  Link2,
  MessageCircleQuestion,
  Pencil,
  Plus,
  Sparkles,
  Table2,
  Tag,
  Terminal,
  Trash2,
  Unlink,
  Wand2,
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
  collectBoardRelationships,
  computeBoardGraph,
  createBlankBoard,
  findInlineLinks,
  formatRelativeAge,
  mutateSelectionLink,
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
  ElementKind,
  QuestionThread,
  SelectionTarget,
  ViewportState,
} from './canvas-model'
import { createLifeProject, createToddlerStageBoard, LIFE_CODEBASE_DEFAULT } from './seed-toddler'
import { boardStore, openExternalUrl } from './board-bridge'
import { runCanvasEdit, runCanvasQuestion } from './canvas-ai'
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
  initialMode: 'question' | 'edit'
}

const CHART_TEMPLATE = [
  '| Column | Detail |',
  '| --- | --- |',
  '| Row 1 | Highlight text and right-click to link |',
  '| Row 2 | Add relationships like `part of` or `is a` |',
].join('\n')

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
      if (contextMenu || linkPicker || aiPrompt || connectionsOpen) return
      if ((e.target as HTMLElement)?.closest('input, textarea')) return
      setPeekWindows((old) => {
        if (!old.length) return old
        const top = old.reduce((a, b) => (b.z > a.z ? b : a), old[0])
        return old.filter((w) => w.id !== top.id)
      })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [contextMenu, linkPicker, aiPrompt, connectionsOpen])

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
          elementCount: next.elements.length,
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
            const hasLife = await boardStore.pathExists(LIFE_CODEBASE_DEFAULT).catch(() => false)
            const lifeCodebase = hasLife ? LIFE_CODEBASE_DEFAULT : undefined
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
          loaded = await boardStore.read(targetId)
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
    const next = await boardStore.read(id)
    if (!next) return
    setBoard(next)
    setSelectedId(undefined)
    setEditingId(undefined)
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

  // ─── Derived graph & active codebase ─────────────────────────────────────

  const activeProject = useMemo(
    () => projects.find((p) => p.id === board?.projectId) ?? projects[0],
    [projects, board?.projectId],
  )
  const effectiveCodebasePath = activeProject?.codebasePath || board?.codebasePath

  const elements = board?.elements ?? []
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

  const createElementAt = useCallback(
    (x: number, y: number, kind: ElementKind = 'note', title?: string, body?: string) => {
      const cur = boardRef.current
      if (!cur) return undefined
      const defaultTitle =
        title || (kind === 'chart' ? 'New Chart' : kind === 'concept' ? 'New Concept' : 'New Note')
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
        width: kind === 'chart' ? 520 : 340,
        z: maxZ() + 1,
        body: body ?? (kind === 'chart' ? CHART_TEMPLATE : ''),
        updatedAt: Date.now(),
      }
      mutateBoard((b) => ({ ...b, elements: [...b.elements, el] }), true)
      setSelectedId(id)
      setEditingId(id)
      return el
    },
    [mutateBoard],
  )

  const deleteElement = useCallback(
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
          snippets.push(`![${label}](${filename})`)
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
              ? { ...el, body: (el.body.trimEnd() ? el.body.trimEnd() + '\n\n' : '') + snippets.join('\n\n') }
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
    const width = 340
    const approxH = 220
    const collides = (cx: number, cy: number) =>
      cur.elements.some(
        (other) =>
          cx < other.x + other.width + 24 &&
          cx + width + 24 > other.x &&
          cy < other.y + (other.height ?? 260) + 24 &&
          cy + approxH + 24 > other.y,
      )
    let x = Math.round((src?.x ?? 100) + (src?.width ?? 360) + 50)
    let y = Math.round(src?.y ?? 100)
    if (collides(x, y)) {
      let found = false
      for (let ring = 0; ring < 12 && !found; ring++) {
        for (const [dx, dy] of [
          [0, (ring + 1) * 260],
          [0, -(ring + 1) * 260],
          [(ring + 1) * 380, 0],
          [-(src ? src.width + width + 100 : 420), ring * 260],
        ]) {
          const cx = Math.max(40, x + dx)
          const cy = Math.max(40, y + dy)
          if (!collides(cx, cy)) {
            x = cx
            y = cy
            found = true
            break
          }
        }
      }
    }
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
        const appended = (item.body.trimEnd() ? item.body.trimEnd() + '\n\n' : '') + `> [${snippetLabel}](qa:${qaId})`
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

  const submitAiEdit = async ({
    elementId,
    selectedText,
    instruction,
  }: {
    elementId: string
    selectedText?: string
    instruction: string
  }) => {
    const conn = activeConnectionOf(connStateRef.current)
    const curBoard = boardRef.current
    if (!conn || !curBoard) return
    const el = curBoard.elements.find((e) => e.id === elementId)
    if (!el) return

    setAiPrompt(null)
    window.getSelection()?.removeAllRanges()
    setBusyElements((old) => new Set(old).add(elementId))
    const previousBody = el.body

    try {
      const nextBody = await runCanvasEdit({
        connection: conn,
        board: { ...curBoard, codebasePath: effectiveCodebasePath },
        element: el,
        graph: computeBoardGraph(curBoard.elements),
        selectedText,
        instruction,
      })
      setUndoMap((old) => ({ ...old, [elementId]: previousBody }))
      mutateBoard(
        (b) => ({
          ...b,
          elements: b.elements.map((item) =>
            item.id === elementId ? { ...item, body: nextBody, updatedAt: Date.now() } : item,
          ),
        }),
        true,
      )
      setStatusError('')
    } catch (e) {
      setStatusError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyElements((old) => {
        const next = new Set(old)
        next.delete(elementId)
        return next
      })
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
            id: 'ask-ai',
            label: 'Ask AI question…',
            hint: 'Purple Q&A',
            icon: <MessageCircleQuestion size={14} className="accent-violet" />,
            onSelect: () =>
              openAiPromptBox({
                elementId: el.id,
                selection: sel,
                selectedText: sel.text,
                anchor: anchorBox,
                initialMode: 'question',
              }),
          },
          {
            id: 'edit-ai',
            label: 'Edit with AI…',
            icon: <Wand2 size={14} className="accent-orange" />,
            onSelect: () =>
              openAiPromptBox({
                elementId: el.id,
                selection: sel,
                selectedText: sel.text,
                anchor: anchorBox,
                initialMode: 'edit',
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
              icon: <MessageCircleQuestion size={14} className="accent-violet" />,
              onSelect: () =>
                openAiPromptBox({
                  elementId: el.id,
                  selection: { mode: 'anchor', anchorIndex: anchor.index, text: anchor.label },
                  selectedText: anchor.label,
                  anchor: anchorBox,
                  initialMode: 'question',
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
          label: editingId === el.id ? 'Finish editing text' : 'Edit text manually',
          icon: <Pencil size={14} />,
          dividerBefore: items.length > 0,
          onSelect: () => setEditingId((cur) => (cur === el.id ? undefined : el.id)),
        },
        ...(!req.selection && !req.clickedLink
          ? [
              {
                id: 'ai-card-ask',
                label: 'Ask AI about element…',
                icon: <MessageCircleQuestion size={14} className="accent-violet" />,
                onSelect: () =>
                  openAiPromptBox({
                    elementId: el.id,
                    anchor: anchorBox,
                    initialMode: 'question',
                  }),
              },
              {
                id: 'ai-card-edit',
                label: 'Edit element with AI…',
                icon: <Sparkles size={14} className="accent-orange" />,
                onSelect: () =>
                  openAiPromptBox({
                    elementId: el.id,
                    anchor: anchorBox,
                    initialMode: 'edit',
                  }),
              },
            ]
          : []),
        {
          id: 'delete-card',
          label: 'Delete element',
          icon: <Trash2 size={14} />,
          danger: true,
          dividerBefore: true,
          onSelect: () => deleteElement(el.id),
        },
      )

      setContextMenu({
        x: req.x,
        y: req.y,
        quote: req.selection?.text || req.clickedLink?.label,
        items,
      })
    },
    [elementsById, editingId, handleActivateLink, deleteElement],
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
            id: 'new-note',
            label: 'New note element here',
            icon: <Plus size={14} />,
            onSelect: () => createElementAt(at.worldX, at.worldY, 'note'),
          },
          {
            id: 'new-chart',
            label: 'New table / chart element here',
            icon: <Table2 size={14} />,
            onSelect: () => createElementAt(at.worldX, at.worldY, 'chart'),
          },
          {
            id: 'new-concept',
            label: 'New concept / tag node here',
            icon: <Tag size={14} />,
            onSelect: () => createElementAt(at.worldX, at.worldY, 'concept', 'Category'),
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
          <span className="brand-pill">Canvas</span>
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
                      title="Click to collapse · Double-click to rename"
                      onClick={() => toggleProjectCollapsed(proj.id)}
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
                      className={`iconbtn${proj.codebasePath ? ' linked-repo' : ''}`}
                      aria-label={`Link codebase folder for ${proj.name}`}
                      title={
                        proj.codebasePath
                          ? `Linked codebase: ${proj.codebasePath} (click to change)`
                          : `Link codebase folder to ${proj.name}`
                      }
                      onClick={() => void pickProjectCodebase(proj.id)}
                    >
                      <Folder size={13} />
                    </button>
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
              title={`Test storage folder: ${boardsDir}\nClick to open in Finder`}
              onClick={() => void boardStore.reveal(board?.id)}
            >
              <FolderOpen size={12} />
              <span>{folderBaseName(boardsDir.replace(/\/boards$/, ''))}/boards</span>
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
              elements={elements}
              graph={graph}
              elementsById={elementsById}
              questions={board.questions}
              initialViewport={board.viewport}
              selectedId={selectedId}
              editingId={editingId}
              busyElements={busyElements}
              undoMap={undoMap}
              onViewportChange={(vp: ViewportState) => mutateBoard((cur) => ({ ...cur, viewport: vp }))}
              onSelect={setSelectedId}
              onBringToFront={bringToFront}
              onMoveElement={moveElement}
              onResizeElement={resizeElement}
              onUpdateElement={updateElement}
              onCreateElementAt={(x, y, kind) => createElementAt(x, y, kind)}
              onStartEdit={(id) => {
                setSelectedId(id)
                setEditingId(id)
              }}
              onStopEdit={() => setEditingId(undefined)}
              onDeleteElement={deleteElement}
              onUndoElement={undoElementEdit}
              onActivateLink={handleActivateLink}
              onElementContextMenu={handleElementContextMenu}
              onCanvasContextMenu={handleCanvasContextMenu}
              onOpenAiPrompt={(elementId, rect) =>
                openAiPromptBox({
                  elementId,
                  anchor: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
                  initialMode: 'question',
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
            />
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
          elements={elements}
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
                initialMode: 'question',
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
              updateElement(elId, {
                body: (target.body.trimEnd() ? target.body.trimEnd() + '\n\n' : '') + answerText,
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
          initialMode={aiPrompt.initialMode}
          hasConnection={Boolean(activeConn)}
          onSubmit={(mode, promptText) => {
            const rect = new DOMRect(
              aiPrompt.anchor.x,
              aiPrompt.anchor.y,
              aiPrompt.anchor.width ?? 1,
              aiPrompt.anchor.height ?? 1,
            )
            if (mode === 'question') {
              void submitAiQuestion({
                elementId: aiPrompt.elementId,
                selection: aiPrompt.selection,
                selectedText: aiPrompt.selectedText,
                anchorRect: rect,
                questionText: promptText,
              })
            } else {
              void submitAiEdit({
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
