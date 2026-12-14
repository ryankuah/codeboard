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
| **PDF & Slides** | `.pdf`, `.pptx` | Read-only `pdf.js` viewer; `.pptx` decks render in the card (view-only; agents edit them) with a text-outline fallback |
| **Image & Video** | Local media or pasted clips | Non-destructive canvas annotations on images (flattened into a marked copy when dragged into a thread) plus Cropper crop/rotate/resize; local and pasted video playback |
| **Browser & DevTools** | Embedded Chromium webview | Desktop and mobile viewport presets, attached DevTools subcard, automatic agent inspection on `localhost`, explicit **Allow agent** opt-in for external sites, and **Take over** pause guard |
| **Device** | `expo-device-hub` + `agent-device` | Live iOS Simulator stream with interactive touch and keyboard input; Android Emulator boot, screenshots, and agent control |
| **Terminal** | Project shell | Per-command shell runner (non-PTY) that keeps `cwd` and scrollback across commands, with ANSI output, `⌃C` interrupt, command history, and clickable `localhost` URLs; output readable by agents via MCP |
| **HTML Widget** | `.codeboard/elements/<id>/index.html` | HTML/CSS/JS card running in an isolated iframe with your permissions via `window.codeboard` and a **Live** / **Code** toggle |

## Thread controls

Drafts and queued messages stay with their thread. Drop a card on the message to insert a reference at the pointer, or elsewhere on the thread to use the last caret position. Click the reference in a sent message to open the card.

Highlight text in a card and right-click the selection to open a fork beside it. The fork quotes the selection and waits for your message. You can also right-click a reply without selecting text to quote the block under the pointer. Forks have the same composer, drafts and controls as the main thread.

Use the history icon in the thread header to hide or show all work history. Click **Working** or **Worked** to toggle one turn. Expand an MCP server, tool and numbered call to inspect its input and output. Questions and approvals remain visible.

Threads, forks and delegated tasks can work in the same project and on the same file concurrently. Agents are instructed to re-read files and preserve concurrent changes. Simultaneous writes can still conflict.

While the agent works, **Enter** queues a follow-up. **Steer** sends it to the current turn on supported providers. **Stop** interrupts that turn and leaves queued messages available to resume or remove. Scroll up to pause automatic scrolling and return to the bottom to follow the reply again.

### Slash commands

Type `/` or enter `/help` in a main, forked or embedded chat. Use ↑ and ↓ to choose a command, Tab or Enter to select it, and Esc to close the menu.

| Command | Action |
| --- | --- |
| `/skill` | Pick a local skill. Add your request after its name, then send. You can also type `/skill name request` or `/name request`. |
| `/attach` | Open the board reference picker. |
| `/fork` | Quote the latest completed reply in a fork. |
| `/history` | Toggle the visibility of all work history. |
| `/new` | Start a separate thread beside this one. |
| `/stop` | Cancel the current turn and leave the queue paused. |
| `/clear` | Confirm removal of this thread’s messages and quoted context. Its next message starts a fresh agent session. Finish or stop any running turn and resolve the queue first. Other cards, files and provider-side logs remain. |

The picker finds `SKILL.md` files one folder below project and home skill directories. It checks `.agents/skills` and the selected provider’s directory (`.codex/skills`, `.claude/skills` or `.agent/skills`), plus Codex’s `.system` and Antigravity’s `~/.gemini/antigravity/skills`. A project skill takes precedence over a user skill with the same name. The agent receives the selected manifest path and instructions to read and follow it.

## Keyboard shortcuts and canvas controls

| Action | Shortcut / Gesture |
| --- | --- |
| Select / Pan | <kbd>V</kbd> (or <kbd>1</kbd>) / <kbd>H</kbd> |
| Freehand pen (draw on board or annotate images) | <kbd>P</kbd> (or <kbd>X</kbd>) |
| Rectangle / Ellipse / Arrow / Text / Eraser | <kbd>R</kbd> / <kbd>O</kbd> / <kbd>A</kbd> / <kbd>T</kbd> / <kbd>E</kbd> |
| Undo last drawing | <kbd>⌘</kbd><kbd>Z</kbd> |
| Exit tool / deselect / close picker | <kbd>Esc</kbd> |
| Scroll a card | Start scrolling over it, selected or unselected. Start on empty space to pan the board. |
| Zoom around pointer | Trackpad pinch or <kbd>⌘</kbd> + scroll |
| Quick-pick model (when model picker is open) | <kbd>⌘</kbd><kbd>1</kbd> – <kbd>⌘</kbd><kbd>9</kbd> |
| Send a message or queue it while working | <kbd>Enter</kbd> |
| Steer the current turn | <kbd>⌘</kbd><kbd>Enter</kbd> |
| New line in a message | <kbd>Shift</kbd><kbd>Enter</kbd> |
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
  - `card_delete` — remove a card by ID and keep its backing files. Running work on that card stops. Ordinary subcards move up one level and locked subcards close with the card.
  - `file_read` — extract readable text from source files, `.docx`, `.xlsx`, `.pdf`, and `.pptx`
- **Live browsers:**
  - `browser_list` — list open browser cards, URLs, error counts, and agent-control state
  - `browser_snapshot` — return DOM elements with CSS selectors, visible page text, console/network errors, and screenshot (optional inline PNG)
  - `browser_act` — drive a live browser card (`navigate`, `reload`, `click`, `type`, `press`, `scroll`)
  - `browser_console` — read recent console warnings/errors and failed network requests
  - `browser_open` — open a new desktop or mobile browser card on the canvas
- **Mobile devices:**
  - Threads referencing a Device card automatically receive an `agent_device` stdio MCP server (via `agent-device`) pinned to that iOS Simulator or Android Emulator.

## Embedding live cards in widgets

In an HTML card, open **Code**, place the caret and choose **Insert card…**. Select a new document, a new chat or an existing card, then **Save & run**. The same markup works in inline `widget` replies.

```html
<codeboard-card kind="doc" key="notes" title="Notes" style="height:220px">Initial text</codeboard-card>
<codeboard-card kind="thread" key="chat" title="Discuss" style="height:420px"></codeboard-card>
```

A stable key creates one real subcard. The title and initial text apply only on creation. Rerunning the widget keeps edits, conversations and drafts. Removing a slot leaves the card accessible from the board tree. Use a new key to replace a deleted card.

Use `<codeboard-card card-id="CARD_ID"></codeboard-card>` for an existing card. Its single live view moves into the slot and returns to its usual placement when the slot is removed. A card can appear in one slot at a time. HTML cards, locked panels and circular layouts are excluded. Slots follow CSS layout and scrolling. The widget receives no access to the embedded editor or chat DOM.

For dynamic layouts, `codeboard.embedCard(container, { kind: 'doc', key: 'notes', title: 'Notes', text: 'Initial text' })` or `codeboard.embedCard(container, cardId)` appends and returns the slot element.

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
- **Browser cards:** Cards share a persistent browser session. If a site blocks embedded sign-in, use **Open in default browser** on the site before starting sign-in. That session stays in the default browser. Agents can inspect and drive `localhost` URLs automatically; external sites remain blocked until you opt in with **Allow agent**, and **Take over** pauses agent control at any time.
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
