<p align="center">
  <img src="build/icon.png" width="112" alt="Codeboard icon">
</p>

<h1 align="center">Codeboard</h1>

<p align="center">
  <strong>An infinite spatial board that rethinks the vertical, thread-based approach to working with AI agents.</strong><br>
  Threads, files, previews and live widgets sit side by side, with your agents working across the board.
</p>

<p align="center">
  <a href="https://github.com/ryankuah/codeboard/releases/latest/download/Codeboard-arm64.dmg"><img src="https://img.shields.io/badge/Download-Apple%20Silicon-f2ab74?style=for-the-badge&logo=apple&logoColor=white" alt="Download for Apple Silicon"></a>
  <a href="https://github.com/ryankuah/codeboard/releases/latest/download/Codeboard-x64.dmg"><img src="https://img.shields.io/badge/Download-Intel%20Mac-3a3d45?style=for-the-badge&logo=apple&logoColor=white" alt="Download for Intel Macs"></a>
</p>

<p align="center">
  <a href="https://github.com/ryankuah/codeboard/releases/latest"><img src="https://img.shields.io/github/v/release/ryankuah/codeboard?label=latest&color=f2ab74" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/macOS-arm64%20%7C%20x64-3a3d45" alt="macOS arm64 and x64">
  <img src="https://img.shields.io/badge/works%20with-Claude%20Code%20%7C%20Codex%20%7C%20Antigravity-3a3d45" alt="Works with Claude Code, Codex and Antigravity">
</p>

<p align="center"><img src="docs/hero.gif" alt="Building a waitlist page on a Codeboard board: a thread edits the site, desktop and phone previews update, a fork answers a side question, a widget shows new signups and a deploy goes live" width="100%"></p>
<p align="center"><a href="docs/hero.mp4">▶ Watch in full quality (MP4)</a></p>

## Why a board

In a chat thread, everything goes below the last thing. The answer that mattered, the file you're editing and the page you're building all scroll out of view, and starting a new chat means explaining it all again.

Codeboard puts them on one canvas instead. What matters stays in view, your agents get the cards they need as context, and you can see the whole project at once.

## Features

### Threads that branch

Chat with Claude Code, Codex or Antigravity in a thread card. Agents work in your project folder, and you see a live trace of their thinking, tool calls and diffs. Fork from any message to try a side question: the fork nests under its thread as a subcard, and if it goes better, make it the main thread.

<p align="center"><img src="docs/threads.gif" alt="A thread adds a pricing toggle with a live trace, then a fork from its reply opens beside it as a subcard" width="100%"></p>

### Pull it out, pass it on

Drag part of a reply onto the board and it becomes its own card, so it never gets buried in past turns. Drag any card into another thread and that agent gets it as context: a pointer it reads through Codeboard's MCP server, not a wall of pasted text. Cards can hold their own subcards, as deep as you like, so related things travel together.

<p align="center"><img src="docs/pull-out.gif" alt="A section of a reply is dragged onto the board as its own card, then dropped into another thread as context" width="100%"></p>

### Work on your files

Open Markdown, Word, Excel and CSV, PDF and code files as cards, and preview PowerPoint decks. Each card is the real file in your project, so you and your agent edit the same thing, and the card updates the moment the agent changes it.

Pictures work the same way. Drag a screenshot out of a thread, circle what's wrong, and drag it back in: the agent gets a copy with your marks on it. Crop, rotate and resize without leaving the board.

<p align="center"><img src="docs/files.gif" alt="Markdown, Word, spreadsheet, PDF and code cards side by side, then an agent edits the essay while the card updates" width="100%"></p>

### Preview everything

Put your site in a browser card at desktop width and another at phone width, side by side. An iOS Simulator card streams your app onto the board, and agents can tap through it on their own.

<p align="center"><img src="docs/previews.gif" alt="A desktop browser, a phone-width browser and an iOS Simulator all update after one change" width="100%"></p>

### Build your own widgets

Ask an agent for a widget and it builds a live HTML card that can run commands, read files and call APIs. Make a table of your database's newest rows, a deploy status that turns green when it's live, or a button that runs your tests. Each one is built for your project in a single prompt, and it stays on the board.

<p align="center"><img src="docs/widgets.gif" alt="Widgets on the board: newest database rows, a deploy going from Building to Ready, and a button that runs the tests" width="100%"></p>

Terminal, DevTools, image and video cards are on the board too. Right-click anywhere on the board to add one.

## Works with your agents

Codeboard doesn't call a model API and has no account of its own. It runs the coding agent you already use, with your existing sign-in and plan. **Install one and sign in before you open Codeboard:**

| Agent | Install | Then |
| --- | --- | --- |
| [Claude Code](https://docs.claude.com/en/docs/claude-code) | `npm install -g @anthropic-ai/claude-code` | Run `claude` once and sign in |
| [Codex CLI](https://github.com/openai/codex) | `npm install -g @openai/codex` | Run `codex` once and sign in |
| [Antigravity CLI](https://antigravity.google/docs/cli/install) | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | Run `agy` once and sign in |

Then open **Settings** at the bottom of the sidebar and switch your agent on under **Providers**. Each project is a folder on your Mac: the agent works in that folder, where it can read, edit and create files and run commands.

## Your board lives next to your code

A project keeps its board in `<your-repo>/.codeboard/`, and that folder carries its own `.gitignore`. The board itself (its layout, threads and logs) stays out of your commits. What you make on it is committed with your code: documents in `.codeboard/files/`, pictures in `.codeboard/assets/` and widgets in `.codeboard/elements/`. Files you open from elsewhere in the repo stay where they are.

## Install

1. Download the DMG for [Apple Silicon](https://github.com/ryankuah/codeboard/releases/latest/download/Codeboard-arm64.dmg) or [Intel](https://github.com/ryankuah/codeboard/releases/latest/download/Codeboard-x64.dmg). Every version is on the [Releases page](https://github.com/ryankuah/codeboard/releases).
2. Open it and drag **Codeboard** into **Applications**.

Codeboard is signed and notarized, and updates itself. Built with Electron, React and TipTap.

<details>
<summary>Run from source</summary>

With Node.js 24+ and one of the agent CLIs installed:

```sh
npm install
npm start
```

`npm test` runs the unit tests, and `npm run test:desktop` drives the real app end to end.

</details>

## License

Codeboard is licensed under the [GNU Affero General Public License v3.0 or later](LICENSE). It includes third-party software under its own licenses, listed in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
