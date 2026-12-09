// Board → disk: write doc and HTML card bodies to their files, then clear them from board.json.
// Board functions stay pure and set `body` when content changes (an agent's card_update, a chat drop, a legacy reply
// marker); this module is the one place that turns that body into file content. It also gives docs without a file
// (old boards, docs made before the project had a folder) one under .codeboard/files/.
import { FILES_DIR, docFileFormat, pendingFileSyncs, resolveFilePath, settleFileSync, slugForFile, toStoredPath } from '../core/files'
import type { FileSync } from '../core/files'
import { boardStore, cardFiles } from './bridge'
import { htmlToFileText } from './doc-editor'
import type { AppStore } from './store'

export type FileSyncer = {
  /** Write whatever the project's board has pending. Cheap to call after every commit. */
  run(projectId: string): void
  /** Ready `.codeboard/files/` (and check git tracks it) before creating a file there; once per folder. */
  filesDirReady(codebasePath: string): Promise<void>
}

export function createFileSyncer(store: AppStore, notify: (note: string) => void): FileSyncer {
  const inFlight = new Set<string>()
  /** Last body that failed to write, per card, so a failing write isn't retried in a tight loop. */
  const failed = new Map<string, string>()
  const readyFolders = new Map<string, Promise<void>>()

  const filesDirReady = (codebasePath: string): Promise<void> => {
    let p = readyFolders.get(codebasePath)
    if (!p) {
      p = cardFiles
        .ensureFilesDir(codebasePath)
        .then((r) => {
          if (r.note) notify(r.note)
        })
        .catch(() => {})
      readyFolders.set(codebasePath, p)
    }
    return p
  }

  async function syncOne(projectId: string, codebasePath: string | undefined, s: FileSync): Promise<void> {
    if (s.type === 'write-html') {
      const abs = await boardStore.elementAbsPath(projectId, s.cardId)
      await cardFiles.writeText(abs, s.html, { notify: true })
      store.commit(projectId, (b) => settleFileSync(b, s.cardId, s.html))
      return
    }
    if (s.type === 'write-doc') {
      const abs = resolveFilePath(codebasePath, s.file)
      await cardFiles.writeText(abs, htmlToFileText(s.html, docFileFormat(abs)), { notify: true })
      store.commit(projectId, (b) => settleFileSync(b, s.cardId, s.html))
      return
    }
    if (!codebasePath) return
    await filesDirReady(codebasePath)
    const created = await cardFiles.createFile({
      dir: resolveFilePath(codebasePath, FILES_DIR),
      stem: slugForFile(s.title),
      ext: 'md',
      text: s.html ? htmlToFileText(s.html, 'markdown') : '',
    })
    store.commit(projectId, (b) => settleFileSync(b, s.cardId, s.html, toStoredPath(codebasePath, created.path)))
  }

  function run(projectId: string): void {
    if (!cardFiles.available() || !boardStore.available()) return
    const board = store.board(projectId)
    if (!board) return
    const codebasePath = store.project(projectId)?.codebasePath
    for (const s of pendingFileSyncs(board, { docsToFiles: Boolean(codebasePath) })) {
      const key = `${projectId}:${s.cardId}`
      if (inFlight.has(key) || failed.get(key) === s.html) continue
      inFlight.add(key)
      syncOne(projectId, codebasePath, s)
        .then(
          () => {
            failed.delete(key)
            inFlight.delete(key)
            // The body may have changed again while this write was in flight.
            run(projectId)
          },
          (e) => {
            failed.set(key, s.html)
            inFlight.delete(key)
            console.warn(`Couldn't write ${s.type} for ${s.cardId}:`, e)
          },
        )
    }
  }

  return { run, filesDirReady }
}
