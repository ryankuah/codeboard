// The Codeboard MCP server's board tools (board_list, card_read, thread_read, card_create, card_update), answered
// from the renderer's board state. This is the only way agents see the board.
import { addCard, createThreadSubcard, updateCardContent } from '../core/board'
import { cardAbsPath, docFileFormat, FILES_DIR, resolveFilePath, slugForFile, toStoredPath } from '../core/files'
import { isHtmlBody } from '../core/html'
import { cardKind, cardOf, isThreadCard, threadPropsOf } from '../core/model'
import { boardStore, browserBridge, cardFiles, terminalBridge } from './bridge'
import type { McpRequest } from './bridge'
import { htmlToFileText } from './doc-editor'
import type { FileSyncer } from './file-sync'
import type { AppStore } from './store'

export type BoardToolDeps = {
  store: AppStore
  fileSync: FileSyncer
  /** Rename a card; a file-backed card's file is renamed with it. */
  renameCardAndFile(projectId: string, cardId: string, title: string): Promise<void>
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

async function answer({ store, fileSync, renameCardAndFile }: BoardToolDeps, req: McpRequest): Promise<void> {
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
      // A picture isn't read as text: like the other media below, its card answers with the file's path.
      if (file && ck === 'image') return reply(true, { id: c.id, kind: ck, title: c.title, filePath: file })
      if (file && cardFiles.available()) {
        // A file card: its content is the file's readable text (Markdown, code, sheet rows, document text…).
        const t = await cardFiles.fileText(file, offset, limit)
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
        const snap = terminalBridge.available() ? await terminalBridge.read(c.id).catch(() => null) : null
        return reply(true, {
          id: c.id,
          kind: 'terminal',
          title: c.title,
          cwd: snap?.cwd || (c.props?.cwd as string) || '',
          running: Boolean(snap?.running),
          command: snap?.command || '',
          exitCode: snap?.exitCode ?? null,
          ...paginate(snap?.output || ''),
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

    if (req.op === 'card_create') {
      const kind = args.kind === 'html' ? 'html' : 'doc'
      const title = String(args.title || '').trim() || (kind === 'html' ? 'HTML Element' : 'Document')
      const content = String(args.content ?? '')
      const placement = args.placement === 'main' ? 'main' : 'subcard'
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
      store.commit(pid, (b) => {
        const res = req.threadId
          ? createThreadSubcard(b, req.threadId, { kind, title, content, placement, file })
          : addCard(b, { kind, title, body: file ? '' : content, ...(file ? { props: { file } } : {}), x: 120, y: 120 })
        createdId = res.id
        return res.board
      })
      if (createdId) await fileSync.settled(pid, createdId)
      return reply(true, {
        id: createdId,
        kind,
        title,
        ...(docPath ? { path: docPath } : {}),
        placement: req.threadId ? placement : 'main',
        ...(req.threadId ? (placement === 'main' ? { threadIsNowSubcardOf: createdId } : { attachedToThread: req.threadId }) : {}),
      })
    }

    if (req.op === 'card_update') {
      const id = String(args.id || '').trim()
      const existing = cardOf(curBoard, id)
      if (!existing || (existing.kind !== 'doc' && existing.kind !== 'html')) {
        throw new Error(`Editable doc/html card not found: ${id}`)
      }
      const title = typeof args.title === 'string' ? args.title : undefined
      const content = typeof args.content === 'string' ? args.content : undefined
      const docFile = existing.kind === 'doc' ? cardAbsPath(existing, codebasePath) : undefined
      if (docFile && cardFiles.available()) {
        // A file-backed doc: write the file (the card reloads), and rename it with the card.
        if (content !== undefined) await cardFiles.writeText(docFile, docTextFor(content, docFileFormat(docFile)), { notify: true })
        if (title?.trim() && title.trim() !== existing.title) await renameCardAndFile(pid, id, title.trim())
        return reply(true, { id, kind: existing.kind, title: title?.trim() || existing.title, path: cardAbsPath(cardOf(store.board(pid)!, id), codebasePath), updated: true })
      }
      store.commit(pid, (b) => updateCardContent(b, id, { title, content }).board)
      await fileSync.settled(pid, id)
      return reply(true, { id, kind: existing.kind, title: title ?? existing.title, updated: true })
    }

    throw new Error(`Unknown board MCP op: ${req.op}`)
  } catch (e) {
    reply(false, undefined, errorText(e))
  }
}
