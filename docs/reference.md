← [Back to README](../README.md)

# Codeboard Reference

Complete reference for Codeboard's built-in card types, keyboard shortcuts, local MCP server tools, HTML widget API, and security model.

## Card types

Right-click empty space on the canvas to add a card, paste a URL or media clip (`⌘V`), or drop files from Finder.

| Card | Backed by | Details |
| --- | --- | --- |
| **Thread** | Claude Code, Codex, Antigravity | Live traces of thinking, tool calls, and diffs; message forking (native session fork on Claude Code and Codex, plus ACP `session/fork` when supported), **Make main** (`⇄` header swap button), and model / thinking-effort picker |
| **Doc** | `.md`, `.markdown`, `.txt` | TipTap Markdown editor live-synced to disk |
| **Code** | 40+ text and source extensions | CodeMirror 6 editor live-synced to disk (syntax highlighting for JS/TS, Python, HTML/XML/SVG/Vue/Svelte, CSS/SCSS/LESS, and JSON) |
| **Sheet & Word** | `.xlsx`, `.csv`, `.docx` | Embedded Univer spreadsheets and SuperDoc Word editor; cards lock read-only while a referencing agent turn is running |
| **PDF & Slides** | `.pdf`, `.pptx` | Read-only `pdf.js` viewer; `.pptx` decks render via LibreOffice (`brew install --cask libreoffice`) with an automatic text-outline fallback |
| **Image & Video** | Local media or pasted clips | Non-destructive canvas annotations on images (flattened into a marked copy when dragged into a thread) plus Cropper crop/rotate/resize; local and pasted video playback |
| **Browser & DevTools** | Embedded Chromium webview | Desktop and mobile viewport presets, attached DevTools subcard, automatic agent inspection on `localhost`, explicit **Allow agent** opt-in for external sites, and **Take over** pause guard |
| **Device** | `expo-device-hub` + `agent-device` | Live iOS Simulator stream with interactive touch and keyboard input; Android Emulator boot, screenshots, and agent control |
| **Terminal** | Project shell | Per-command shell runner (non-PTY) that keeps `cwd` and scrollback across commands, with ANSI output, `⌃C` interrupt, command history, and clickable `localhost` URLs; output readable by agents via MCP |
| **HTML Widget** | `.codeboard/elements/<id>/index.html` | HTML/CSS/JS card running in an isolated iframe with your permissions via `window.codeboard` and a **Live** / **Code** toggle |

## Keyboard shortcuts and canvas controls

| Action | Shortcut / Gesture |
| --- | --- |
| Select / Pan | <kbd>V</kbd> (or <kbd>1</kbd>) / <kbd>H</kbd> |
| Freehand pen (draw on board or annotate images) | <kbd>P</kbd> (or <kbd>X</kbd>) |
| Rectangle / Ellipse / Arrow / Text / Eraser | <kbd>R</kbd> / <kbd>O</kbd> / <kbd>A</kbd> / <kbd>T</kbd> / <kbd>E</kbd> |
| Undo last drawing | <kbd>⌘</kbd><kbd>Z</kbd> |
| Exit tool / deselect / close picker | <kbd>Esc</kbd> |
| Zoom around pointer | Trackpad pinch or <kbd>⌘</kbd> + scroll |
| Quick-pick model (when model picker is open) | <kbd>⌘</kbd><kbd>1</kbd> – <kbd>⌘</kbd><kbd>9</kbd> |
| Copy selected reply blocks as Markdown | <kbd>⌘</kbd><kbd>C</kbd> |
| Interrupt running command in Terminal card | <kbd>⌃</kbd><kbd>C</kbd> |
| Open link from a Doc card in your default browser | <kbd>⌘</kbd> + click |
| Add cards quickly | Right-click canvas, paste (<kbd>⌘</kbd><kbd>V</kbd>) a URL/image/video, or drop files from Finder |

## Local MCP server tools

Every agent thread connects automatically to Codeboard's local Streamable HTTP MCP server (`127.0.0.1`, authenticated with Bearer tokens including per-thread tokens):

- **Board and files:**
  - `board_list` — list active cards on the current project board (`id`, `kind`, `title`, `file`, `parentId`)
  - `card_read` — read a card by id (file path + extracted text for file cards, source/state/liveContext for HTML widgets, snapshot + errors for browsers, cwd/status/output for terminals, file path for media), with pagination
  - `thread_read` — read paginated messages from another thread card
  - `card_create` — create a `doc` (saved to `.codeboard/files/<title>.md`) or `html` widget (`.codeboard/elements/<id>/index.html`) as a `subcard` or `main` card
  - `card_update` — update an existing `doc` or `html` card in place
  - `file_read` — extract readable text from source files, `.docx`, `.xlsx`, `.pdf`, and `.pptx`
- **Live browsers:**
  - `browser_list` — list open browser cards, URLs, error counts, and agent-control state
  - `browser_snapshot` — return DOM elements with CSS selectors, visible page text, console/network errors, and screenshot (optional inline PNG)
  - `browser_act` — drive a live browser card (`navigate`, `reload`, `click`, `type`, `press`, `scroll`)
  - `browser_console` — read recent console warnings/errors and failed network requests
  - `browser_open` — open a new desktop or mobile browser card on the canvas
- **Mobile devices:**
  - Threads referencing a Device card automatically receive an `agent_device` stdio MCP server (via `agent-device`) pinned to that iOS Simulator or Android Emulator.

## HTML widget API (`window.codeboard`)

Custom HTML widgets live in `.codeboard/elements/<id>/index.html`. They render inside an isolated iframe, receive Codeboard's theme CSS variables, and talk to the main process through `window.codeboard` with your user permissions and no confirmation prompts:

- `exec(command, args[])` — run a program in the project folder (`shell: false`, 60s timeout; string commands containing shell metacharacters are rejected); runs with your full user permissions (subprocesses are not confined to the project folder and can access files outside it or modify `.git`); returns `{ code, stdout, stderr, durationMs }`
- `fs.list(relPath?)` / `fs.read(relPath)` / `fs.write(relPath, content)` / `fs.mkdir(relPath)` / `fs.delete(relPath)` — project-scoped file helper (cannot escape the project folder or write/mkdir/delete inside `.git`)
- `fetch(url, { method?, headers?, body? })` — HTTP(S) proxy without CORS limits (supports optional host-bound `{{secret:NAME}}` placeholders configured in **Settings → Secrets**); returns `{ ok, status, statusText, headers, text }`
- `state.get()` / `state.set(value)` — per-widget JSON persistence stored in `.codeboard/elements/<id>/state.json`
- `setContext(textOrObject)` — publish live widget state so agents can inspect it via `card_read`
- `setStatus({ label, tone?: "neutral" | "ok" | "warn" | "error" })` — display a status pill on the card header (`null` clears it)
- `askAgent(prompt?)` — open or start a linked thread referencing the widget and optionally send a prompt

## Security

- **Agent execution and approvals:** Threads run your local agent CLI inside the project folder using your existing sign-in and plan; Codeboard never proxies model traffic. To keep multi-card workflows unblocked, writable threads auto-approve standard workspace actions by default: **Claude Code** runs with `permissionMode: 'bypassPermissions'` (`allowDangerouslySkipPermissions: true`); **Codex** runs in `sandbox: 'workspace-write'` with `approvalPolicy: 'on-request'` and auto-accepts workspace file, command, and MCP approvals while still prompting on network policy or permission escalations; **Antigravity (ACP)** auto-allows workspace `read`, `search`, `edit`, and `mcp` actions while prompting on shell execution and user questions. Read-only threads (used when a project has no linked folder) disallow file writes and shell tools in Claude Code, run Codex in a `read-only` sandbox, and disable auto-approval in Antigravity (ACP) so actions prompt before running.
- **Electron renderer:** Runs with `sandbox: true`, `contextIsolation: true`, and `nodeIntegration: false`. External navigation in the main window is blocked.
- **Local MCP server:** Binds strictly to `127.0.0.1` on an ephemeral port and requires `Authorization: Bearer <token>` (using per-thread tokens plus a launch token).
- **Widget execution boundary:** Widgets run without confirmation prompts, so only open or create widgets you trust. `exec` spawns binaries directly with `shell: false` (60s timeout; shell metacharacters in string commands are rejected), but subprocesses still run with your full OS user permissions and can read or modify files outside the project (including `.git`). The separate `fs` helper resolves symlinks, confines paths to the project folder, and blocks writes/mkdir/deletes inside `.git`. `fetch` restricts requests to `http://` and `https://` with a 2 MB response cap; optional per-project widget secrets configured in **Settings → Secrets** are encrypted via the macOS Keychain (`safeStorage`) when available and substituted via `{{secret:NAME}}` only when the destination hostname (including redirects) matches the secret's bound host. Because `board.json` is gitignored, `.codeboard/elements/` files in a cloned repository do not run automatically unless referenced by a card on your board.
- **Browser cards:** Agents can inspect and drive `localhost` URLs automatically; external sites remain blocked until you opt in with **Allow agent**, and **Take over** pauses agent control at any time.
- **Network and updates:** Codeboard sends no analytics or telemetry. The only automatic internet requests the app itself makes are checking for and downloading updates from GitHub Releases via `electron-updater` (agent CLIs, device tooling on localhost, browser/media cards, and widgets make their own requests).

### Git storage

`.codeboard/` includes its own `.gitignore` that leaves `.gitignore`, `files/`, `assets/`, and `elements/` eligible for Git tracking by default while ignoring `board.json` and `logs/`. If a repository's root `.gitignore` has a blanket `.codeboard/` ignore rule, Codeboard narrows that rule to `/.codeboard/*` and `!/.codeboard/files/` so documents in `.codeboard/files/` stay eligible for Git tracking (in that case, `assets/` and `elements/` remain ignored unless un-ignored).

## Development scripts and layout

Requires **Node.js 22.12+** (tested on 24) and at least one supported agent CLI on your `PATH`.

| Script | What it does |
| --- | --- |
| `npm start` | Type-check, build with Vite, and launch Electron |
| `npm run build` | Run `tsc --noEmit` and build the renderer bundle |
| `npm test` | Run core and Electron unit tests (`node --test`) |
| `npm run test:desktop` | Build and drive the real Electron app end to end |
| `npm run demo` | Re-record the README GIF/MP4 clips from the real app (see [scripts/demo/README.md](../scripts/demo/README.md)) |

Codebase layout:

- `src/core/` — board model, card registry, file helpers, and agent runner
- `src/ui/` — React + React Flow canvas, card views, and TipTap / CodeMirror / Univer / SuperDoc / `pdf.js` editors
- `electron/` — Electron main process, Claude/Codex/ACP CLI adapters, local MCP server, file sync, and device hub

## FAQ

- **Can multiple agent threads run at once?** Yes. Each thread card maintains its own session on the board, even across different providers.
- **What happens to my files if I stop using Codeboard?** Nothing is locked in. Repo files stay where they are, and board-created documents, media, and widgets live as plain files under `.codeboard/`.
- **Does a project have to be a Git repository?** No. Any folder on your Mac works; Codeboard stores board data in `.codeboard/` inside that folder.
- **My agent CLI isn't detected or fails to sign in — how do I fix it?** Run `claude`, `codex`, or `agy acp --login` in your terminal first to verify the binary is on your `PATH` and authenticated, then open **Settings → Providers** in Codeboard to re-check its status.
