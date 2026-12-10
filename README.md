<p align="center">
  <img src="build/icon.png" width="60" height="60" alt="Codeboard icon">
</p>

<h1 align="center">Codeboard</h1>

<p align="center">
  <strong>Coding agents on an infinite macOS canvas, not a scrolling chat.</strong><br>
  Runs Claude Code, Codex, or Antigravity with your existing plan — no Codeboard account or extra API keys.
</p>

<p align="center">
  <a href="https://github.com/ryankuah/codeboard/releases/latest/download/Codeboard-arm64.dmg"><img src="https://img.shields.io/badge/Download-Apple%20Silicon-b05116?style=for-the-badge&logo=apple&logoColor=white" alt="Download for Apple Silicon"></a>
  <a href="https://github.com/ryankuah/codeboard/releases/latest/download/Codeboard-x64.dmg"><img src="https://img.shields.io/badge/Download-Intel%20Mac-2d333b?style=for-the-badge&logo=apple&logoColor=white" alt="Download for Intel Mac"></a>
</p>

<p align="center">
  <a href="https://github.com/ryankuah/codeboard/releases/latest"><img src="https://img.shields.io/github/v/release/ryankuah/codeboard?label=latest&color=b05116" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--or--later-2d333b" alt="AGPL-3.0-or-later license"></a>
</p>

<p align="center">
  <a href="#features">Features</a> · <a href="#install">Install</a> · <a href="#storage-and-security">Security</a> · <a href="docs/reference.md">Reference</a>
</p>

<p align="center">
  <img src="docs/hero.gif" alt="Building a waitlist page on a Codeboard canvas: an agent thread edits the site while desktop and phone previews update, a fork answers a side question, a live SQLite widget tracks signups, and a deploy goes live" width="100%">
</p>
<p align="center">
  <sub>Recorded in the real app with a scripted agent · <a href="docs/hero.mp4">Download MP4 (3.2 MB)</a></sub>
</p>

## Why a board

In a chat thread, everything piles up below the last message. The answer that mattered, the file you're editing, and the page you're building scroll out of view; starting a new chat means explaining it all again.

Codeboard puts the thread alongside your files, previews, and widgets on one canvas. Pull any answer out onto the board, drop it into another agent's thread as live context, and see the whole project at once.

## Features

### Threads that branch

Run Claude Code, Codex, and Antigravity side by side, each with a live trace of thinking, tool calls, and diffs. Fork from any message to try a side question: the fork opens beside it as a subcard, and if it turns out better, swap it into the main thread.

<p align="center"><img src="docs/threads.gif" alt="A thread adds a pricing toggle with a live trace, then a fork from its reply opens beside it as a subcard" width="100%"></p>

### Pull it out, pass it on

Drag any block or image out of a reply onto the board so it stays in view. Drop any card into another thread and that agent reads it on demand via Codeboard's local MCP server, not as a wall of pasted text. Cards can nest subcards as deep as you like, so related work travels together.

<p align="center"><img src="docs/pull-out.gif" alt="A section of a reply is dragged onto the board as its own card, then dropped into another thread as context" width="100%"></p>

### Work on real files together

Open Markdown, code, Word, Excel, and CSV files to edit directly on the board, plus PDFs and PowerPoint decks as read-only previews. Each card is backed by the real file in your repo and reloads when an agent saves, prompting if you have unsaved edits.

Screenshots work the same way: drag one out of a thread, circle what's wrong, crop, rotate, or resize it, and drag it back in so the agent gets a marked copy while the original stays clean.

<p align="center"><img src="docs/files.gif" alt="Markdown, Word, spreadsheet, PDF, and code cards side by side while an agent edits the document and the card updates" width="100%"></p>

### Preview everything

Put a desktop browser, a phone-width browser, and an iOS Simulator side by side on your live-reloading dev server. One edit refreshes all three together, while your agent inspects `localhost` and taps through a simulator you've added to its thread.

<p align="center"><img src="docs/previews.gif" alt="A desktop browser, a phone-width browser, and an iOS Simulator all update after one change" width="100%"></p>

### Build your own widgets

Ask your agent to build a live HTML widget for your project. Widgets can run commands, read project files, and call APIs: build a table of your database's newest rows, a deploy status that turns green when it's live, or a button that runs your tests. Each widget stays on the board and flips between **Live** and **Code** any time.

<p align="center"><img src="docs/widgets.gif" alt="Widgets on the board: newest database rows, a deploy going from Building to Ready, and a button that runs the tests" width="100%"></p>

**More cards:** Terminal, video, attached DevTools, and Android Emulator cards are built in too. Right-click empty canvas space, paste a URL or media clip, or drop files from Finder. See the [reference guide](docs/reference.md) for all card types, shortcuts, FAQ, and the local MCP and widget APIs.

## Install

**Before you start:** install and sign in to at least one supported agent CLI *(skip if you already use one)*:

| Agent | Install | Then run |
| --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/overview) | `curl -fsSL https://claude.ai/install.sh \| bash` | `claude` |
| [Codex CLI](https://github.com/openai/codex) | `npm install -g @openai/codex` | `codex` |
| [Antigravity CLI](https://antigravity.google/docs/cli/install) | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `agy acp --login` |

Then set up Codeboard:

1. Download the DMG for [Apple Silicon](https://github.com/ryankuah/codeboard/releases/latest/download/Codeboard-arm64.dmg) or [Intel](https://github.com/ryankuah/codeboard/releases/latest/download/Codeboard-x64.dmg) ([all releases](https://github.com/ryankuah/codeboard/releases)) and drag **Codeboard** into **Applications** *(signed, notarized, and auto-updating)*.
2. Open **Settings** at the bottom of the sidebar and turn your CLI on under **Providers**.
3. Click <kbd>+</kbd> next to **Projects** to add a folder on your Mac.
4. Click **New thread** (or right-click empty canvas space and choose **Thread**), then try *"Summarize this repo and create a doc card with the architecture"* to watch the live trace run and a new card appear beside it.

> [!NOTE]
> Codeboard is in early development and ships for **macOS 13+ only for now** (Apple Silicon and Intel). Optional cards use local tools when installed: **Xcode** for iOS Simulators, **Android SDK** for Android Emulators, and **LibreOffice** for `.pptx` previews. If a CLI isn't detected or sign-in fails, see [FAQ & troubleshooting](docs/reference.md#faq).

<details>
<summary><strong>Run from source</strong></summary>

With **Node.js 22.12+** (tested on 24) and at least one supported agent CLI on your `PATH`:

```sh
git clone https://github.com/ryankuah/codeboard.git
cd codeboard
npm install
npm start
```

Run `npm test` for unit tests and `npm run test:desktop` to drive the Electron app end to end. Built with Electron, React, React Flow, TipTap, and CodeMirror. See [Development scripts and layout](docs/reference.md#development-scripts-and-layout).

</details>

## Storage and security

Board content lives in `<your-repo>/.codeboard/` next to your code, while files opened from elsewhere in your repo stay in place:

```text
<your-repo>/.codeboard/
├── .gitignore   # allows files/, assets/, elements/ by default
├── files/       # docs and sheets (Git-eligible)
├── assets/      # images and media (Git-eligible)
├── elements/    # custom HTML widgets (Git-eligible)
├── board.json   # layout and threads (ignored)
└── logs/        # agent event logs (ignored)
```

If your repository already ignores `.codeboard/`, see [Git storage](docs/reference.md#git-storage).

- **Agent permissions:** Threads run your local CLI with your existing sign-in and plan; Codeboard never proxies your model traffic. In writable threads, Claude Code runs with all permissions bypassed, Codex auto-approves inside a `workspace-write` sandbox, and Antigravity asks before anything beyond workspace reads, edits, and MCP calls ([full policy](docs/reference.md#security)).
- **No telemetry:** Codeboard sends no analytics. Its only automatic internet requests are checking for and downloading updates from GitHub Releases; agent CLIs, browser/media cards, and widgets make their own requests.
- **Local boundaries:** The MCP server binds strictly to `127.0.0.1` with Bearer tokens, the UI runs in a sandboxed Electron renderer with no Node integration, and browser cards block agent control on external sites until you click **Allow agent** (**Take over** pauses control anytime).

> [!WARNING]
> **Widgets run with your full user permissions and no confirmation prompts.** Custom HTML cards can run local programs with your full filesystem access (including outside the project and `.git`), read and write project files, and make HTTP(S) requests. Only open or create widgets you trust. See [security details](docs/reference.md#security).

## Contributing

Codeboard is built in the open and shaped by [issues](https://github.com/ryankuah/codeboard/issues) and [pull requests](https://github.com/ryankuah/codeboard/pulls). Run `npm test` (and `npm run test:desktop` for UI changes) before opening a PR; see [scripts/demo/README.md](scripts/demo/README.md) if you are updating demo recordings.

## License

Codeboard is licensed under the [GNU Affero General Public License v3.0 or later](LICENSE). Third-party software notices are listed in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
