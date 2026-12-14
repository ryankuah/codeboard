// The Codeboard MCP server's board tools (board_list, card_read, thread_read, card_create, card_update, card_delete, and the card
// side of terminal_*), answered from the renderer's board state. This is the only way agents see the board.
import { addAgentCard, createThreadSubcard, updateCardContent } from '../core/board'
import { defaultViewerFor } from '../core/cards'
import { cardAbsPath, docFileFormat, FILES_DIR, resolveFilePath, slugForFile, titleFromPath, toStoredPath } from '../core/files'
import { isHtmlBody } from '../core/html'
import { cardKind, cardLink, cardOf, isThreadCard, terminalPropsOf, threadPropsOf } from '../core/model'
import { boardStore, browserBridge, cardFiles, terminalBridge } from './bridge'
import type { McpRequest } from './bridge'
import { htmlToFileText } from './doc-editor'
import type { FileSyncer } from './file-sync'
import type { AppStore } from './store'
import type { Connection } from '../core/connections'
import { PROVIDER_DEFAULTS } from '../core/connections'
import type { AgentTarget } from '../core/model'
import { delegateTask, markTaskCancelled, markTasksReported, taskOf, taskStateOf } from '../core/tasks'

export type BoardToolDeps = {
  store: AppStore
  fileSync: FileSyncer
  removeBoardCard(projectId: string, cardId: string): void
  /** Rename a card; a file-backed card's file is renamed with it. */
  renameCardAndFile(projectId: string, cardId: string, title: string): Promise<void>
  /** Delegated tasks: the agents there are, and starting or stopping a thread's turn. */
  tasks?: {
    connections(): Connection[]
    current(): Connection | undefined
    start(projectId: string, threadId: string, replyId: string): void
    cancel(projectId: string, threadId: string, replyId: string): void
  }
}

const PROVIDERS = ['codex', 'claude', 'antigravity'] as const
const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/** What delegate_task can target: each provider with a connection, its models, and which one this thread runs on. */
function capabilities(deps: NonNullable<BoardToolDeps['tasks']>, self: AgentTarget | undefined) {
  const providers = PROVIDERS.flatMap((provider) => {
    const conns = deps.connections().filter((c) => c.provider === provider)
    if (!conns.length) return []
    const conn = conns.find((c) => c.enabled !== false) ?? conns[0]
    const models = [...new Set([...(conn.catalog ?? []).map((m) => m.id), ...PROVIDER_DEFAULTS[provider].models, conn.model].filter(Boolean))]
    return [{ provider, label: PROVIDER_DEFAULTS[provider].label, defaultModel: conn.model || PROVIDER_DEFAULTS[provider].defaultModel, models, enabled: conn.enabled !== false }]
  })
  return {
    self: self ?? null,
    providers,
    options: { effort: EFFORTS.filter(Boolean) },
    isolation: ['shared'],
    modes: ['async', 'wait'],
    rules:
      'For the same provider and model as yours, use your own native subagent tool instead. Tasks run on their own: completion wakes this thread with a message; do not wait on them or poll task_status. ' +
      'Cancel tasks you no longer need with task_cancel. Delegated threads should not delegate further unless their task says to.',
  }
}

/** A delegate_task target from the tool's arguments, checked against the agents there are. */
function targetOf(deps: NonNullable<BoardToolDeps['tasks']>, raw: unknown): AgentTarget | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const t = raw as { provider?: unknown; model?: unknown; options?: { effort?: unknown } }
  const provider = String(t.provider ?? '').trim()
  if (!provider) return undefined
  if (!(PROVIDERS as readonly string[]).includes(provider)) throw new Error(`Unknown provider "${provider}". Call orchestrator_capabilities for the ones there are.`)
  if (!deps.connections().some((c) => c.provider === provider)) {
    throw new Error(`There's no ${provider} connection in Codeboard. Call orchestrator_capabilities for the providers you can use.`)
  }
  const effort = t.options?.effort
  if (effort !== undefined && !(EFFORTS as readonly unknown[]).includes(effort)) throw new Error(`Unknown effort "${String(effort)}". Use one of: ${EFFORTS.filter(Boolean).join(', ')}.`)
  return {
    provider: provider as AgentTarget['provider'],
    ...(typeof t.model === 'string' && t.model.trim() ? { model: t.model.trim() } : {}),
    ...(effort !== undefined ? { effort: effort as AgentTarget['effort'] } : {}),
  }
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** A doc's file text from an agent's content: Markdown is written as is, HTML is converted. */
function docTextFor(content: string, format: 'markdown' | 'text'): string {
  const trimmed = content.trim()
  if (!trimmed) return ''
  if (isHtmlBody(trimmed)) return htmlToFileText(trimmed, format)
  return trimmed + '\n'
}

/** Answer board tool calls until the returned function is called. */
export function listenForBoardTools(deps: BoardToolDeps): () => void {
  if (!boardStore.available()) return () => {}
  return boardStore.onMcpRequest((req) => void answer(deps, req))
}

async function answer({ store, fileSync, renameCardAndFile, removeBoardCard, tasks }: BoardToolDeps, req: McpRequest): Promise<void> {
  const reply = (ok: boolean, value?: unknown, error?: string) =>
    void boardStore.mcpReply({ requestId: req.requestId, ok, value, error })
  try {
    const pid = req.projectId || store.getSnapshot().activeId
    const curBoard = pid ? store.board(pid) : undefined
    if (!pid || !curBoard) throw new Error('No active Codeboard project is open.')
    const args = req.args ?? {}

    const codebasePath = store.project(pid)?.codebasePath

    if (req.op === 'board_list') {
      const cards = curBoard.cards
        .filter((c) => !c.archived)
        .map((c) => {
          const file = cardAbsPath(c, codebasePath)
          return { id: c.id, kind: cardKind(c), title: c.title, ...(file ? { file } : {}), ...(c.parentId ? { parentId: c.parentId } : {}) }
        })
      return reply(true, { projectId: pid, cards })
    }

    if (req.op === 'card_read') {
      const id = String(args.id || '').trim()
      const c = cardOf(curBoard, id)
      if (!c) throw new Error(`Card not found: ${id}`)
      const offset = Math.max(0, Number(args.offset) || 0)
      const limit = Math.min(32000, Math.max(200, Number(args.limit) || 8000))
      const ck = cardKind(c)
      const paginate = (text: string) => {
        const slice = text.slice(offset, offset + limit)
        return {
          content: slice,
          totalLength: text.length,
          offset,
          hasMore: offset + slice.length < text.length,
          ...(offset + slice.length < text.length ? { nextOffset: offset + slice.length } : {}),
        }
      }
      const file = cardAbsPath(c, codebasePath)
      // Pictures, video and audio aren't read as text: like the other media below, the card answers with the file's path.
      if (file && (ck === 'image' || ck === 'video' || ck === 'audio')) return reply(true, { id: c.id, kind: ck, title: c.title, filePath: file })
      if (file && cardFiles.available()) {
        // A file card: its content is the file's readable text (Markdown, code, sheet rows, document text…).
        // Other files (the generic view) may be binary: then the card answers with the path, like media.
        const t = await cardFiles.fileText(file, offset, limit).catch((e) => {
          if (ck === 'file') return null
          throw e
        })
        if (!t) return reply(true, { id: c.id, kind: ck, title: c.title, filePath: file, note: 'Not a text file; open it with your own tools.' })
        return reply(true, {
          id: c.id,
          kind: ck,
          title: c.title,
          path: file,
          content: t.text,
          totalLength: t.total,
          offset: t.offset,
          hasMore: t.hasMore,
          ...(t.hasMore ? { nextOffset: t.offset + t.text.length } : {}),
          editWith: 'Edit the file at `path` with your own tools; the card reloads when it changes.',
        })
      }
      if (ck === 'doc') {
        return reply(true, { id: c.id, kind: 'doc', title: c.title, ...paginate(c.body || '') })
      }
      if (ck === 'html') {
        const [html, state, absPath] = await Promise.all([
          boardStore.readElementHtml(pid, c.id).catch(() => null),
          boardStore.readElementState(pid, c.id).catch(() => null),
          boardStore.elementAbsPath(pid, c.id).catch(() => undefined),
        ])
        return reply(true, {
          id: c.id,
          kind: 'html',
          title: c.title,
          filePath: absPath ?? c.htmlFile,
          liveContext: c.liveContext,
          statusBadge: c.statusBadge,
          state,
          ...paginate(html ?? c.body ?? ''),
        })
      }
      if (ck === 'browser') {
        let snap: Awaited<ReturnType<typeof browserBridge.captureContext>> = null
        if (browserBridge.available()) {
          try {
            snap = await browserBridge.captureContext(pid, c.id, { fromAgent: true })
          } catch (e) {
            // Agent control is off for this page, or the user took over: say so rather than read it anyway.
            const why = e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e)
            if (/Allow agent|Take over/.test(why)) return reply(false, undefined, why)
          }
        }
        return reply(true, {
          id: c.id,
          kind: 'browser',
          title: snap?.title || c.title,
          url: snap?.url || (c.props?.url as string) || '',
          screenshotPath: snap?.screenshotAbsPath,
          consoleErrors: snap?.consoleErrors ?? [],
          networkErrors: snap?.networkErrors ?? [],
          ...paginate(snap?.text || ''),
        })
      }
      if (ck === 'terminal') {
        const snap = terminalBridge.available() ? await terminalBridge.read(c.id, 400).catch(() => null) : null
        return reply(true, {
          id: c.id,
          kind: 'terminal',
          title: c.title,
          cwd: snap?.cwd || (c.props?.cwd as string) || '',
          running: Boolean(snap?.running),
          command: snap?.command || '',
          exitCode: snap?.exitCode ?? null,
          ...paginate(snap?.text || ''),
        })
      }
      if (ck === 'thread') {
        const msgs = threadPropsOf(c).messages
        return reply(true, {
          id: c.id,
          kind: 'thread',
          title: c.title,
          messageCount: msgs.length,
          messages: msgs.slice(offset, offset + Math.min(40, limit)).map((m) => ({ id: m.id, role: m.role, text: m.text })),
        })
      }
      const absPath = c.asset ? await boardStore.assetAbsPath(pid, c.asset).catch(() => undefined) : undefined
      return reply(true, { id: c.id, kind: ck, title: c.title, filePath: absPath ?? c.asset })
    }

    if (req.op === 'thread_read') {
      const id = String(args.id || '').trim()
      const c = cardOf(curBoard, id)
      if (!c || !isThreadCard(c)) throw new Error(`Thread not found: ${id}`)
      const msgs = threadPropsOf(c).messages
      const offset = Math.max(0, Number(args.offset) || 0)
      const limit = Math.min(100, Math.max(1, Number(args.limit) || 40))
      const slice = msgs.slice(offset, offset + limit)
      return reply(true, {
        id: c.id,
        title: c.title,
        totalMessages: msgs.length,
        offset,
        hasMore: offset + slice.length < msgs.length,
        messages: slice.map((m) => ({ id: m.id, role: m.role, text: m.text, ...(m.quote ? { quote: m.quote } : {}) })),
      })
    }

    // ─── Delegated tasks ───
    if (req.op === 'orchestrator_capabilities' || req.op === 'delegate_task' || req.op === 'task_status' || req.op === 'task_cancel') {
      if (!tasks) throw new Error('Delegating tasks is not available here.')
      const self = req.threadId ? cardOf(curBoard, req.threadId) : undefined
      const selfTp = self && isThreadCard(self) ? threadPropsOf(self) : undefined
      const selfTarget: AgentTarget | undefined =
        selfTp?.agentConnection ?? (tasks.current() ? { provider: tasks.current()!.provider, model: tasks.current()!.model, ...(tasks.current()!.effort ? { effort: tasks.current()!.effort } : {}) } : undefined)
      if (req.op === 'orchestrator_capabilities') return reply(true, capabilities(tasks, selfTarget))

      if (req.op === 'delegate_task') {
        if (!req.threadId || !self) throw new Error('delegate_task can only be called from a thread.')
        const task = String(args.task ?? '').trim()
        if (!task) throw new Error('task is required: the full instructions for the new thread (it sees nothing else).')
        if (args.isolation === 'worktree') throw new Error('isolation "worktree" is not available yet; use "shared" (the same project folder).')
        // Default: the same agent as this thread (a task thread on another agent delegates on that agent too).
        const target = targetOf(tasks, args.target) ?? selfTp?.agentConnection
        const title = String(args.title ?? '').trim() || task.split('\n')[0].slice(0, 60)
        const mode = args.mode === 'wait' ? 'wait' : 'async'
        let made: { id: string; replyId: string } | undefined
        store.commit(pid, (b) => {
          const r = delegateTask(b, req.threadId!, {
            task,
            title,
            mode,
            target,
            placement: args.placement === 'board' ? 'board' : 'subcard',
            near: typeof args.near === 'string' ? args.near.trim() : undefined,
          })
          made = r
          return r.board
        })
        if (!made) throw new Error('Could not create the task thread.')
        tasks.start(pid, made.id, made.replyId)
        return reply(true, {
          id: made.id,
          title,
          link: cardLink(made.id),
          status: 'running',
          target: target ?? selfTarget ?? null,
          mode,
          next:
            mode === 'wait'
              ? 'Waiting for the result.'
              : 'Completion wakes this thread with a message. Do not wait on it or poll it; carry on with other work or end your turn.',
        })
      }

      const id = String(args.id ?? '').trim()
      const c = cardOf(curBoard, id)
      if (!c || !taskOf(c)) throw new Error(`Task not found: ${id}`)
      if (req.op === 'task_status') {
        const state = taskStateOf(c)
        // A waiting delegate_task call got the result: the parent needn't be woken for it.
        if (args.consume === true && state.status !== 'running') store.commit(pid, (b) => markTasksReported(b, [id]))
        return reply(true, state)
      }
      // task_cancel: stop its turn; the parent asked, so it isn't woken about it.
      const running = threadPropsOf(c).messages.find((m) => m.status === 'running')
      store.commit(pid, (b) => markTaskCancelled(b, id))
      if (running) tasks.cancel(pid, id, running.id)
      return reply(true, { ...taskStateOf(cardOf(store.board(pid)!, id) ?? c), status: 'cancelled' })
    }

    if (req.op === 'card_create' && typeof args.file === 'string' && args.file.trim()) {
      // A file the agent made (a sheet, Word doc, slides…), shown as a card backed by it in its format's viewer.
      const abs = codebasePath ? resolveFilePath(codebasePath, args.file.trim()) : args.file.trim()
      const viewer = defaultViewerFor(abs)
      const title = String(args.title || '').trim() || titleFromPath(abs)
      const placement = args.placement === 'board' || args.placement === 'main' ? 'board' : 'subcard'
      const near = typeof args.near === 'string' ? args.near.trim() : undefined
      let createdId = ''
      let placed: 'subcard' | 'board' = placement
      store.commit(pid, (b) => {
        const res = addAgentCard(b, req.threadId, { kind: viewer, title, props: { file: toStoredPath(codebasePath, abs) }, placement, near })
        createdId = res.id
        placed = res.placement
        return res.board
      })
      return reply(true, {
        id: createdId,
        kind: viewer,
        title,
        link: cardLink(createdId),
        path: abs,
        placement: placed,
        ...(placed === 'subcard' && req.threadId ? { attachedToThread: req.threadId } : {}),
      })
    }

    if (req.op === 'card_create') {
      const kind = args.kind === 'html' ? 'html' : 'doc'
      const title = String(args.title || '').trim() || (kind === 'html' ? 'HTML Element' : 'Document')
      const content = String(args.content ?? '')
      const placement = args.placement === 'board' || args.placement === 'main' ? 'board' : 'subcard'
      const near = typeof args.near === 'string' ? args.near.trim() : undefined
      // A doc is a Markdown file under .codeboard/files/ (projects with a folder); board.json keeps only its path.
      let docPath: string | undefined
      if (kind === 'doc' && codebasePath && cardFiles.available()) {
        await fileSync.filesDirReady(codebasePath)
        const created = await cardFiles.createFile({
          dir: resolveFilePath(codebasePath, FILES_DIR),
          stem: slugForFile(title),
          ext: 'md',
          text: docTextFor(content, 'markdown'),
        })
        docPath = created.path
      }
      const file = docPath ? toStoredPath(codebasePath, docPath) : undefined
      // An HTML card's content goes in as its body; the file sync writes it to index.html. Reply once it's there.
      let createdId = ''
      let placed = placement
      store.commit(pid, (b) => {
        const res = req.threadId
          ? createThreadSubcard(b, req.threadId, { kind, title, content, placement, near, file })
          : addAgentCard(b, undefined, { kind, title, body: file ? '' : content, ...(file ? { props: { file } } : {}), placement: 'board', near })
        createdId = res.id
        placed = res.placement
        return res.board
      })
      if (createdId) await fileSync.settled(pid, createdId)
      return reply(true, {
        id: createdId,
        kind,
        title,
        link: cardLink(createdId),
        ...(docPath ? { path: docPath } : {}),
        placement: placed,
        ...(placed === 'subcard' && req.threadId ? { attachedToThread: req.threadId } : {}),
      })
    }

    if (req.op === 'terminal_open') {
      const title = String(args.title || '').trim() || 'Terminal'
      const near = typeof args.near === 'string' ? args.near.trim() : undefined
      let createdId = ''
      let placed: 'subcard' | 'board' = 'subcard'
      store.commit(pid, (b) => {
        const res = addAgentCard(b, req.threadId, {
          kind: 'terminal',
          title,
          props: codebasePath ? { cwd: codebasePath } : {},
          placement: args.placement === 'board' ? 'board' : 'subcard',
          near,
        })
        createdId = res.id
        placed = res.placement
        return res.board
      })
      return reply(true, { id: createdId, title, link: cardLink(createdId), placement: placed, cwd: codebasePath ?? '' })
    }

    if (req.op === 'terminal_lookup') {
      const id = String(args.id || '').trim()
      const c = cardOf(curBoard, id)
      if (!c || c.archived || cardKind(c) !== 'terminal') throw new Error(`Terminal card not found: ${id}. Open one with terminal_open.`)
      return reply(true, { id, title: c.title, link: cardLink(id), cwd: terminalPropsOf(c).cwd || codebasePath || '' })
    }

    if (req.op === 'card_delete') {
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      if (!id) throw new Error('card_delete requires a card id.')
      const c = cardOf(curBoard, id)
      if (!c) throw new Error(`Card not found: ${id}`)
      removeBoardCard(pid, id)
      return reply(true, { id, title: c.title, kind: cardKind(c), deleted: true })
    }

    if (req.op === 'card_update') {
      const id = String(args.id || '').trim()
      const existing = cardOf(curBoard, id)
      if (!existing || (cardKind(existing) !== 'doc' && existing.kind !== 'html')) {
        throw new Error(`Editable doc/html card not found: ${id}`)
      }
      const title = typeof args.title === 'string' ? args.title : undefined
      const content = typeof args.content === 'string' ? args.content : undefined
      const docFile = cardKind(existing) === 'doc' ? cardAbsPath(existing, codebasePath) : undefined
      if (docFile && cardFiles.available()) {
        // A file-backed doc: write the file (the card reloads), and rename it with the card.
        if (content !== undefined) await cardFiles.writeText(docFile, docTextFor(content, docFileFormat(docFile)), { notify: true })
        if (title?.trim() && title.trim() !== existing.title) await renameCardAndFile(pid, id, title.trim())
        return reply(true, { id, kind: cardKind(existing), title: title?.trim() || existing.title, path: cardAbsPath(cardOf(store.board(pid)!, id), codebasePath), updated: true })
      }
      store.commit(pid, (b) => updateCardContent(b, id, { title, content }).board)
      await fileSync.settled(pid, id)
      return reply(true, { id, kind: cardKind(existing), title: title ?? existing.title, updated: true })
    }

    throw new Error(`Unknown board MCP op: ${req.op}`)
  } catch (e) {
    reply(false, undefined, errorText(e))
  }
}
