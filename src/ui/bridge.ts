// Typed IPC bridges to the Electron main process: the board store, agent CLI runner, browser webviews, terminals and web links.
import type { BrowserContextSnapshot, TerminalContextSnapshot } from '../core/cards'
import type { Connection, DetectResult, ProviderStatus, Show, Started } from '../core/connections'
import type { Board, Project } from '../core/model'
import type { AgentApi, AgentEvent } from '../core/runner'

type IpcReply<T = unknown> = { ok: boolean; value?: T; error?: string }
type RawBridge = {
  call: (op: string, args?: unknown) => Promise<IpcReply>
  pathForFile?: (file: File) => string
  onEvent?: (cb: (payload: unknown) => void) => () => void
  mcpReply?: (payload: { requestId: string; ok: boolean; value?: unknown; error?: string }) => Promise<unknown>
  onMcpRequest?: (cb: (payload: unknown) => void) => () => void
}

type BridgeName = 'board' | 'agent' | 'files' | 'browser' | 'terminal' | 'devices' | 'cardfiles'
const raw = (name: BridgeName) =>
  (globalThis as Record<string, unknown>)[name] as RawBridge | undefined

async function call<T>(name: BridgeName, op: string, args?: unknown): Promise<T> {
  const b = raw(name)
  if (!b) throw new Error('Only available in the desktop app')
  const res = await b.call(op, args)
  if (!res.ok) throw new Error(res.error || `${name} ${op} failed`)
  return res.value as T
}

export type ImportedAsset = {
  name: string
  absPath: string
  relPath: string
  kind: 'image' | 'video'
}

export type ExecResult = {
  code: number
  stdout: string
  stderr: string
  durationMs: number
}

/** A board tool call from the Codeboard MCP server (board_list, card_read, thread_read, card_create, card_update, card_delete). */
export type McpRequest = { requestId: string; op: string; projectId?: string; threadId?: string; args?: Record<string, unknown> }

export type InstalledSkill = { name: string; path: string; description: string }

export const boardStore = {
  listSkills: (projectId: string, provider: string) => call<InstalledSkill[]>('board', 'listSkills', { projectId, provider }),
  available: () => Boolean(raw('board')),
  pathForFile: (file: File) => raw('board')?.pathForFile?.(file) || '',
  list: () => call<{ projects: Project[] }>('board', 'list'),
  /** Serve an inline reply widget's page; returns its name under board-asset://<board>/widgets/. */
  putInlineWidget: (html: string) => call<string>('board', 'putInlineWidget', { html }),
  saveProjects: (projects: Project[]) => call<{ savedAt: number }>('board', 'saveProjects', { projects }),
  defaultParentDir: () => call<string>('board', 'defaultParentDir'),
  createFolder: (folderPath: string) => call<{ path: string; name: string }>('board', 'createFolder', { folderPath }),
  ensureProjectFolder: (folderPath: string) => call<{ path: string; name: string }>('board', 'ensureProjectFolder', { folderPath }),
  read: (projectId: string, codebasePath?: string) => call<unknown>('board', 'read', { projectId, codebasePath }),
  save: (board: Board, codebasePath?: string) => call<{ file: string; savedAt: number }>('board', 'save', { board, codebasePath }),
  delete: (projectId: string) => call<boolean>('board', 'delete', { projectId }),
  pickCodebase: () => call<string | null>('board', 'pickCodebase'),
  pickMedia: () => call<string[]>('board', 'pickMedia'),
  importAsset: (req: { projectId: string; filePath?: string; dataUrl?: string; filename?: string }) =>
    call<ImportedAsset>('board', 'importAsset', req),
  assetAbsPath: (projectId: string, name: string) => call<string>('board', 'assetAbsPath', { projectId, name }),
  /** Where an image from a reply lives in the project (copied into .codeboard/assets/ only if it's outside). */
  resolveImageSrc: (projectId: string, src: string) =>
    call<{ file: string } | { url: string }>('board', 'resolveImageSrc', { projectId, src }),
  writeElementHtml: (projectId: string, elementId: string, html: string) =>
    call<{ absPath: string; relPath: string }>('board', 'writeElementHtml', { projectId, elementId, html }),
  readElementHtml: (projectId: string, elementId: string) =>
    call<string | null>('board', 'readElementHtml', { projectId, elementId }),
  elementAbsPath: (projectId: string, elementId: string) =>
    call<string>('board', 'elementAbsPath', { projectId, elementId }),
  deleteElementFiles: (projectId: string, elementId: string) =>
    call<boolean>('board', 'deleteElementFiles', { projectId, elementId }),
  readElementState: (projectId: string, elementId: string) =>
    call<unknown>('board', 'readElementState', { projectId, elementId }),
  writeElementState: (projectId: string, elementId: string, state: unknown) =>
    call<{ savedAt: number }>('board', 'writeElementState', { projectId, elementId, state }),
  elementFs: (req: { projectId: string; op: 'list' | 'read' | 'write' | 'mkdir' | 'delete'; relPath?: string; content?: string }) =>
    call<unknown>('board', 'elementFs', req),
  elementExec: (req: { projectId: string; command: string; args?: string[] }) =>
    call<ExecResult>('board', 'elementExec', req),
  proxyFetch: (req: { url: string; method?: string; headers?: Record<string, string>; body?: string; projectId?: string }) =>
    call<{ ok: boolean; status: number; statusText: string; headers: Record<string, string>; text: string }>('board', 'proxyFetch', req),
  secretsList: (projectId: string) => call<Array<{ name: string; host: string; updatedAt: number }>>('board', 'secretsList', { projectId }),
  secretsSet: (projectId: string, name: string, value: string, host: string) =>
    call<{ ok: boolean }>('board', 'secretsSet', { projectId, name, value, host }),
  secretsDelete: (projectId: string, name: string) =>
    call<{ ok: boolean }>('board', 'secretsDelete', { projectId, name }),
  onMcpRequest: (cb: (req: McpRequest) => void): (() => void) => {
    const b = raw('board')
    if (!b?.onMcpRequest) return () => {}
    return b.onMcpRequest((payload) => {
      if (payload && typeof payload === 'object' && 'requestId' in payload) cb(payload as McpRequest)
    })
  },
  mcpReply: (payload: { requestId: string; ok: boolean; value?: unknown; error?: string }) => {
    const b = raw('board')
    if (!b?.mcpReply) return Promise.resolve()
    return b.mcpReply(payload)
  },
}

export type AgentBridge = AgentApi & {
  detect(): Promise<DetectResult>
  probe?(commands?: Partial<Record<string, string>>): Promise<DetectResult>
  connect(connection: Connection): Promise<ProviderStatus>
  cancelConnect(): Promise<void>
}

export function agentBridge(): AgentBridge | undefined {
  if (!raw('agent')) return undefined
  return {
    detect: () => call('agent', 'detect'),
    probe: (commands) => call('agent', 'probe', { commands }),
    connect: (connection) => call('agent', 'connect', { connection }),
    cancelConnect: () => call('agent', 'cancelConnect'),
    start: (a) => call<Started>('agent', 'start', a),
    send: (a) => call<Started>('agent', 'send', a),
    fork: (a) => call<{ sessionId: string; threadId?: string }>('agent', 'fork', a),
    respondRequest: (a) => call('agent', 'respondRequest', a),
    show: (a) => call<Show>('agent', 'show', a),
    steer: (a) => call('agent', 'steer', a),
    cancel: (thread, runId) => call('agent', 'cancel', { thread, runId }),
    onEvent: (cb) => {
      const b = raw('agent')
      if (!b?.onEvent) return () => {}
      return b.onEvent((payload) => {
        if (payload && typeof payload === 'object' && 'type' in payload) cb(payload as AgentEvent)
      })
    },
  }
}

export type BrowserDiagnostics = {
  consoleErrors: string[]
  networkErrors: string[]
}

export type BrowserEvent =
  | { type: 'activity'; artifactId: string; active: boolean; label: string }
  | { type: 'devtools'; artifactId: string; open: boolean }
  | {
      type: 'open-card'
      requestId: string
      projectId?: string
      threadId?: string
      placement?: 'subcard' | 'board'
      near?: string
      url: string
      title?: string
      viewportPreset?: 'desktop' | 'mobile'
    }

export const browserBridge = {
  available: () => Boolean(raw('browser')),
  register: (projectId: string, artifactId: string, webContentsId: number, allowAgentControl = false) =>
    call<{ ok: boolean }>('browser', 'register', { projectId, artifactId, webContentsId, allowAgentControl }),
  unregister: (artifactId: string) => call<{ ok: boolean }>('browser', 'unregister', { artifactId }),
  setAgentControl: (artifactId: string, allowAgentControl: boolean) =>
    call<{ ok: boolean }>('browser', 'setAgentControl', { artifactId, allowAgentControl }),
  setPaused: (artifactId: string, paused: boolean) =>
    call<{ ok: boolean; paused: boolean }>('browser', 'setPaused', { artifactId, paused }),
  openCardReply: (requestId: string, res: { artifactId?: string; error?: string }) =>
    call<{ ok: boolean }>('browser', 'openCardReply', { requestId, ...res }),
  onEvent: (cb: (event: BrowserEvent) => void): (() => void) => {
    const b = raw('browser')
    if (!b?.onEvent) return () => {}
    return b.onEvent((payload) => {
      if (payload && typeof payload === 'object' && 'type' in payload) cb(payload as BrowserEvent)
    })
  },
  getDiagnostics: (artifactId: string) => call<BrowserDiagnostics>('browser', 'getDiagnostics', { artifactId }),
  clearDiagnostics: (artifactId: string) => call<{ ok: boolean }>('browser', 'clearDiagnostics', { artifactId }),
  toggleDevTools: (artifactId: string) => call<{ open: boolean }>('browser', 'toggleDevTools', { artifactId }),
  attachDevTools: (browserCardId: string, devtoolsWebContentsId: number) =>
    call<{ ok: boolean }>('browser', 'attachDevTools', { browserCardId, devtoolsWebContentsId }),
  closeDevTools: (browserCardId: string) => call<{ ok: boolean }>('browser', 'closeDevTools', { browserCardId }),
  /** `fromAgent`: an agent asked (card_read), so the card's "Allow agent" and "Take over" settings apply. */
  captureContext: (projectId: string, artifactId: string, { includeScreenshot = true, fromAgent = false } = {}) =>
    call<BrowserContextSnapshot | null>('browser', 'captureContext', { projectId, artifactId, includeScreenshot, fromAgent }),
}

export type TerminalSnapshot = TerminalContextSnapshot & {
  cardId: string
}

/** What a terminal card needs to show a session: its state and the raw output to replay into xterm. */
export type TerminalSession = {
  cardId: string
  cwd: string
  running: boolean
  command: string
  exitCode: number | null
  exited: boolean
  /** Raw pty output (bounded); `seq` counts every character ever emitted, so live chunks can be lined up after it. */
  buffer: string
  seq: number
}

export type TerminalRunResult = TerminalSnapshot & { finished: boolean; output?: string }

export type TerminalEvent =
  | { type: 'output'; cardId: string; chunk: string; end: number }
  | { type: 'state'; cardId: string; cwd: string; running: boolean; command: string; exitCode: number | null; exited: boolean }
  | { type: 'clear'; cardId: string; seq: number }

export const terminalBridge = {
  available: () => Boolean(raw('terminal')),
  ensure: (cardId: string, cwd?: string, size?: { cols: number; rows: number }) =>
    call<TerminalSession>('terminal', 'ensure', { cardId, cwd, ...size }),
  read: (cardId: string, lines?: number) => call<TerminalSnapshot | null>('terminal', 'read', { cardId, lines }),
  /** Type a command at the prompt and press Enter; with waitMs, resolve when it finishes or the wait runs out. */
  run: (cardId: string, command: string, opts?: { cwd?: string; waitMs?: number }) =>
    call<TerminalRunResult>('terminal', 'run', { cardId, command, ...opts }),
  write: (cardId: string, data: string) => call<{ ok: boolean }>('terminal', 'write', { cardId, data }),
  /** Put text at the prompt without running it (waits for the shell to be ready). */
  paste: (cardId: string, text: string, cwd?: string) => call<{ ok: boolean }>('terminal', 'paste', { cardId, text, cwd }),
  resize: (cardId: string, cols: number, rows: number) => call<{ ok: boolean }>('terminal', 'resize', { cardId, cols, rows }),
  interrupt: (cardId: string) => call<{ ok: boolean }>('terminal', 'interrupt', { cardId }),
  clear: (cardId: string) => call<{ ok: boolean }>('terminal', 'clear', { cardId }),
  dispose: (cardId: string) => call<{ ok: boolean }>('terminal', 'dispose', { cardId }),
  onEvent: (cb: (event: TerminalEvent) => void): (() => void) => {
    const b = raw('terminal')
    if (!b?.onEvent) return () => {}
    return b.onEvent((payload) => {
      if (payload && typeof payload === 'object' && 'type' in payload) cb(payload as TerminalEvent)
    })
  },
}

// ─── Files behind file-backed cards (main process: atomic writes, watching, dialogs, previews) ───

export type FileReadResult = { exists: false; path: string } | { exists: true; path: string; hash: string; text?: string; base64?: string }
export type FileEvent = { type: 'changed' | 'restored'; path: string; hash: string } | { type: 'missing'; path: string }
export type SheetData = {
  sheets: Array<{
    name: string
    rows: Array<Array<{ v?: string | number | boolean; f?: string; b?: true; i?: true } | null>>
    colWidths?: number[]
    merges?: string[]
  }>
}

/** URL for an opened file through the read-only codeboard-file:// protocol (PDF and slide previews). */
export function cardFileUrl(absPath: string): string {
  return `codeboard-file://local${absPath.split('/').map(encodeURIComponent).join('/')}`
}

export const cardFiles = {
  available: () => Boolean(raw('cardfiles')),
  stat: (path: string) => call<{ exists: boolean; isFile?: boolean; size?: number; mtimeMs?: number; path: string }>('cardfiles', 'stat', { path }),
  read: (path: string, binary = false) => call<FileReadResult>('cardfiles', 'read', { path, binary }),
  /** `notify`: tell the cards showing this file (for writes that don't come from the card itself). */
  writeText: (path: string, text: string, opts: { exclusive?: boolean; notify?: boolean } = {}) =>
    call<{ path: string; hash: string }>('cardfiles', 'write', { path, text, ...opts }),
  writeBase64: (path: string, base64: string, opts: { notify?: boolean } = {}) =>
    call<{ path: string; hash: string }>('cardfiles', 'write', { path, base64, ...opts }),
  rename: (from: string, to: string) => call<{ path: string }>('cardfiles', 'rename', { from, to }),
  watch: (path: string) => call<{ ok: boolean }>('cardfiles', 'watch', { path }),
  unwatch: (path: string) => call<{ ok: boolean }>('cardfiles', 'unwatch', { path }),
  openDialog: (opts: { title?: string; extensions?: string[]; defaultPath?: string; multi?: boolean } = {}) => call<string[]>('cardfiles', 'openDialog', opts),
  saveDialog: (opts: { title?: string; defaultPath?: string } = {}) => call<string | null>('cardfiles', 'saveDialog', opts),
  ensureFilesDir: (codebasePath: string) => call<{ ok: boolean; note: string }>('cardfiles', 'ensureFilesDir', { codebasePath }),
  /** New file `<dir>/<stem>.<ext>` (or `<stem> 2.<ext>`, … when taken); never overwrites. */
  createFile: (opts: { dir: string; stem: string; ext: string; text?: string; base64?: string; kind?: string }) =>
    call<{ path: string; hash: string }>('cardfiles', 'createFile', opts),
  reveal: (path: string) => call<{ ok: boolean }>('cardfiles', 'reveal', { path }),
  openPath: (path: string) => call<boolean>('cardfiles', 'openPath', { path }),
  /** Move a file in .codeboard/files/ to the Trash (main refuses files anywhere else). */
  trash: (path: string) => call<{ ok: boolean }>('cardfiles', 'trash', { path }),
  sheetRead: (path: string) => call<SheetData & { hash: string }>('cardfiles', 'sheetRead', { path }),
  sheetWrite: (path: string, data: SheetData) => call<{ path: string; hash: string }>('cardfiles', 'sheetWrite', { path, data }),
  fileText: (path: string, offset = 0, limit = 20000) =>
    call<{ path: string; text: string; offset: number; total: number; hasMore: boolean }>('cardfiles', 'fileText', { path, offset, limit }),
  onEvent: (cb: (event: FileEvent) => void): (() => void) => {
    const b = raw('cardfiles')
    if (!b?.onEvent) return () => {}
    return b.onEvent((payload) => {
      if (payload && typeof payload === 'object' && 'type' in payload) cb(payload as FileEvent)
    })
  },
}

// ─── Devices (expo-device-hub via the main process; the hub URL and token never reach the page) ───

export type DevicePlatform = 'ios' | 'android'
export type DeviceInfo = {
  id: string
  name: string
  version: string
  platform: DevicePlatform
  booted: boolean
  supported: boolean
  lastUsedAt: number
}
export type DeviceToolStatus = { name: string; version?: string; pinned?: string; installed: boolean }
export type DeviceToolchain = {
  ios: { available: boolean; detail: string; fix: string; developerDir?: string }
  android: {
    available: boolean
    sdkPath: string
    sdkSource: string
    candidates: string[]
    adb: { found: boolean; path: string; fix: string }
    emulator: { found: boolean; path: string; fix: string }
    avdmanager: { found: boolean; path: string; fix: string }
  }
  tools: { hub: DeviceToolStatus; agentDevice: DeviceToolStatus }
}
export type DeviceHubStatus = { state: 'stopped' | 'starting' | 'running' | 'error'; error: string; startedAt?: number }
export type DeviceSettings = { androidSdkPath: string; agentsCanDrive: boolean; defaultDeviceId: string }
export type DeviceScreen = { width: number; height: number; orientation: string; inputUnavailable: boolean }
export type DeviceEvent =
  | { type: 'hub'; status: DeviceHubStatus }
  | { type: 'screen'; deviceId: string; screen: DeviceScreen }
  | { type: 'input'; deviceId: string; connected: boolean }
export type DeviceRef = { id: string; platform: DevicePlatform; name?: string }

/** URL the page can put in an <img>; the main process proxies it to the hub with the token. */
export function deviceStreamUrl(device: DeviceRef): string {
  return `codeboard-device://hub/vendor/serve-sim/helper/${encodeURIComponent(device.id)}/stream.mjpeg`
}

export const devicesBridge = {
  available: () => Boolean(raw('devices')),
  status: () => call<{ toolchain: DeviceToolchain; hub: DeviceHubStatus; settings: DeviceSettings }>('devices', 'status'),
  list: () => call<{ devices: DeviceInfo[]; warnings: string[]; toolchain: DeviceToolchain }>('devices', 'list'),
  boot: (d: DeviceRef) => call<{ id: string }>('devices', 'boot', d),
  attach: (d: DeviceRef) => call<{ ok: boolean }>('devices', 'attach', d),
  shutdown: (d: DeviceRef) => call<{ ok: boolean }>('devices', 'shutdown', d),
  screenshot: (d: DeviceRef) => call<{ dataUrl: string }>('devices', 'screenshot', d),
  connectInput: (d: DeviceRef) => call<{ ok: boolean; error?: string }>('devices', 'connectInput', { deviceId: d.id, platform: d.platform }),
  disconnectInput: (deviceId: string) => call<{ ok: boolean }>('devices', 'disconnectInput', { deviceId }),
  input: (msg: { deviceId: string; kind: 'touch' | 'key' | 'button' | 'rotate'; [k: string]: unknown }) =>
    call<{ ok: boolean }>('devices', 'input', msg).catch(() => ({ ok: false })),
  setSettings: (patch: Partial<DeviceSettings>) => call<DeviceSettings>('devices', 'setSettings', patch),
  restartHub: () => call<{ hub: DeviceHubStatus }>('devices', 'restartHub'),
  onEvent: (cb: (event: DeviceEvent) => void): (() => void) => {
    const b = raw('devices')
    if (!b?.onEvent) return () => {}
    return b.onEvent((payload) => {
      if (payload && typeof payload === 'object' && 'type' in payload) cb(payload as DeviceEvent)
    })
  },
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!raw('files')) {
    window.open(url, '_blank', 'noopener,noreferrer')
    return
  }
  await call('files', 'openLink', { url })
}

export async function openFilePath(filePath: string): Promise<void> {
  if (!raw('files')) return
  await call('files', 'openPath', { filePath }).catch(() => {})
}
