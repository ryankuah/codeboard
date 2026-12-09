// App state outside React: repo-backed projects and their boards. Saves are debounced and serialized
// per board, and flushed when the window closes.
import { emptyBoard, normalizeBoard } from '../core/model'
import type { Board, Project } from '../core/model'
import { boardStore } from './bridge'

export type Snapshot = {
  loading: boolean
  error: string
  /** A one-off note for the user (e.g. "Updated .gitignore so …"), dismissable. */
  notice: string
  projects: Project[]
  boards: Record<string, Board>
  activeId: string
}

const ACTIVE_KEY = 'codeboard.activeProject.v4'

function slug(name: string, taken: Set<string>): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'project'
  let id = base
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`
  return id
}

export class AppStore {
  private state: Snapshot = { loading: true, error: '', notice: '', projects: [], boards: {}, activeId: '' }
  /** Called after a board changes (and after one loads), so file-backed cards' pending bodies reach their files. */
  afterCommit?: (projectId: string) => void
  private listeners = new Set<() => void>()
  private timers = new Map<string, number>()
  private chains = new Map<string, Promise<unknown>>()
  private dirty = new Set<string>()

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  getSnapshot = () => this.state

  private set(patch: Partial<Snapshot>) {
    this.state = { ...this.state, ...patch }
    for (const fn of this.listeners) fn()
  }

  board(projectId: string): Board | undefined {
    return this.state.boards[projectId]
  }

  project(projectId: string): Project | undefined {
    return this.state.projects.find((p) => p.id === projectId)
  }

  commit(projectId: string, fn: (b: Board) => Board): void {
    const cur = this.state.boards[projectId]
    if (!cur) return
    const next = fn(cur)
    if (next === cur) return
    this.set({ boards: { ...this.state.boards, [projectId]: next } })
    this.scheduleSave(projectId)
    this.afterCommit?.(projectId)
  }

  setNotice(notice: string): void {
    this.set({ notice })
  }

  private scheduleSave(id: string) {
    if (!boardStore.available()) return
    this.dirty.add(id)
    // Throttle saves to at most once every 500ms while streaming so continuous deltas never starve or flood disk I/O.
    if (this.timers.has(id)) return
    this.timers.set(
      id,
      window.setTimeout(() => {
        this.timers.delete(id)
        void this.saveNow(id)
      }, 500),
    )
  }

  private saveNow(id: string): Promise<unknown> {
    const existingTimer = this.timers.get(id)
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer)
      this.timers.delete(id)
    }
    if (!this.dirty.has(id)) return this.chains.get(id) ?? Promise.resolve()
    this.dirty.delete(id)
    const next = (this.chains.get(id) ?? Promise.resolve())
      .catch(() => {})
      .then(() => {
        const b = this.state.boards[id]
        const p = this.project(id)
        return b ? boardStore.save(b, p?.codebasePath) : undefined
      })
      .then(
        () => this.state.error && this.set({ error: '' }),
        (e) => this.set({ error: `Couldn't save: ${e instanceof Error ? e.message : String(e)}` }),
      )
    this.chains.set(id, next)
    return next
  }

  /**
   * The window is closing: send every pending save now. Queued behind a save still in flight, it would wait for a
   * reply the closing window never gets; main writes saves in the order they arrive, so it can't land out of order.
   */
  flush(): void {
    for (const id of [...this.dirty]) {
      window.clearTimeout(this.timers.get(id))
      this.timers.delete(id)
      this.dirty.delete(id)
      const b = this.state.boards[id]
      if (b) this.chains.set(id, boardStore.save(b, this.project(id)?.codebasePath).catch(() => {}))
    }
  }

  // ─── Loading ───────────────────────────────────────────────────────────────

  private started?: Promise<void>
  init(): Promise<void> {
    this.started ??= this.load()
    return this.started
  }

  private async loadBoardFor(project: Project): Promise<Board> {
    if (!boardStore.available()) return emptyBoard(project.id)
    try {
      const raw = await boardStore.read(project.id, project.codebasePath)
      const board = normalizeBoard(raw, project.id)
      // HTML elements: .codeboard/elements/<id>/index.html is the real copy. Older boards mirrored it in board.json:
      // write that copy out if the file is missing, then drop it from the board (the file wins when both exist).
      for (const a of board.cards) {
        if (a.kind === 'html' && a.body) {
          const existing = await boardStore.readElementHtml(project.id, a.id).catch(() => null)
          const written = existing !== null || (await boardStore.writeElementHtml(project.id, a.id, a.body).then(() => true, () => false))
          if (written) a.body = ''
        }
      }
      return board
    } catch (e) {
      this.set({ notice: e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e) })
      return emptyBoard(project.id)
    }
  }

  private async load(): Promise<void> {
    try {
      const projects: Project[] = boardStore.available() ? (await boardStore.list()).projects : []
      this.set({ projects })
      const loadedBoards: Record<string, Board> = {}
      await Promise.all(
        projects.map(async (p) => {
          loadedBoards[p.id] = await this.loadBoardFor(p)
        }),
      )
      this.set({ boards: loadedBoards })
      for (const id of Object.keys(loadedBoards)) this.afterCommit?.(id)
      let wanted = ''
      try {
        wanted = localStorage.getItem(ACTIVE_KEY) || ''
      } catch {
        /* storage unavailable */
      }
      if (projects.length) {
        const activeId = projects.some((p) => p.id === wanted) ? wanted : projects[0].id
        this.set({ activeId })
      }
      this.set({ loading: false })
    } catch (e) {
      this.set({ loading: false, error: e instanceof Error ? e.message : String(e) })
    }
  }

  async open(projectId: string): Promise<void> {
    const proj = this.project(projectId)
    if (proj && !this.state.boards[projectId]) {
      const board = await this.loadBoardFor(proj)
      this.set({ boards: { ...this.state.boards, [projectId]: board } })
      this.afterCommit?.(projectId)
    }
    this.set({ activeId: projectId })
    try {
      localStorage.setItem(ACTIVE_KEY, projectId)
    } catch {
      /* storage unavailable */
    }
  }

  // ─── Projects ──────────────────────────────────────────────────────────────

  private async saveProjects(projects: Project[]) {
    this.set({ projects })
    if (boardStore.available()) await boardStore.saveProjects(projects)
  }

  /** Add a repo-backed project by opening an existing folder or creating a new one. */
  async addProject(opts: { mode: 'open' | 'create'; folderPath: string; name?: string }): Promise<Project> {
    let resolvedPath = opts.folderPath.trim()
    let defaultName = resolvedPath.split(/[\\/]/).filter(Boolean).pop() || 'Project'
    if (boardStore.available()) {
      const res =
        opts.mode === 'create'
          ? await boardStore.createFolder(resolvedPath)
          : await boardStore.ensureProjectFolder(resolvedPath)
      resolvedPath = res.path
      defaultName = res.name || defaultName
    }
    // Reuse existing entry if this folder is already added.
    const existing = this.state.projects.find((p) => p.codebasePath === resolvedPath)
    if (existing) {
      await this.open(existing.id)
      return existing
    }
    const now = Date.now()
    const name = opts.name?.trim() || defaultName
    const id = slug(name, new Set(this.state.projects.map((p) => p.id)))
    const project: Project = { id, name, codebasePath: resolvedPath, createdAt: now, updatedAt: now }
    await this.saveProjects([...this.state.projects, project])
    const board = await this.loadBoardFor(project)
    this.set({ boards: { ...this.state.boards, [id]: board } })
    this.afterCommit?.(id)
    if (boardStore.available()) {
      await boardStore.save(board, project.codebasePath).catch(() => {})
    }
    await this.open(id)
    return project
  }

  async renameProject(id: string, name: string): Promise<void> {
    await this.saveProjects(this.state.projects.map((p) => (p.id === id ? { ...p, name, updatedAt: Date.now() } : p)))
  }

  async setProjectFolder(id: string, codebasePath: string | undefined): Promise<void> {
    // Pending edits belong to the current folder: write them there before the project points elsewhere.
    await this.saveNow(id)
    await this.saveProjects(this.state.projects.map((p) => (p.id === id ? { ...p, codebasePath, updatedAt: Date.now() } : p)))
    const proj = this.project(id)
    if (proj && codebasePath) {
      const board = await this.loadBoardFor(proj)
      this.set({ boards: { ...this.state.boards, [id]: board } })
      this.afterCommit?.(id)
    }
  }

  async deleteProject(id: string): Promise<void> {
    window.clearTimeout(this.timers.get(id))
    this.timers.delete(id)
    this.dirty.delete(id)
    if (boardStore.available()) await boardStore.delete(id).catch(() => {})
    const boards = { ...this.state.boards }
    delete boards[id]
    const projects = this.state.projects.filter((p) => p.id !== id)
    this.set({ boards })
    await this.saveProjects(projects)
    if (this.state.activeId === id) {
      if (projects[0]) await this.open(projects[0].id)
      else this.set({ activeId: '' })
    }
  }
}
