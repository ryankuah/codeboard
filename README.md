<p align="center">
  <img src="build/icon.png" width="112" alt="Codeboard icon">
</p>

<h1 align="center">Codeboard</h1>

<p align="center">
  <strong>A spatial planning board for working with AI coding agents.</strong><br>
  Follow-ups branch sideways into linked cards instead of getting buried in a chat thread.
</p>

<p align="center">
  <a href="https://github.com/ryankuah/codeboard/releases/latest/download/Codeboard-arm64.dmg"><img src="https://img.shields.io/badge/Download-Apple%20Silicon-f2ab74?style=for-the-badge&logo=apple&logoColor=white" alt="Download for Apple Silicon"></a>
  <a href="https://github.com/ryankuah/codeboard/releases/latest/download/Codeboard-x64.dmg"><img src="https://img.shields.io/badge/Download-Intel%20Mac-3a3d45?style=for-the-badge&logo=apple&logoColor=white" alt="Download for Intel Macs"></a>
</p>

<p align="center">
  <a href="https://github.com/ryankuah/codeboard/releases/latest"><img src="https://img.shields.io/github/v/release/ryankuah/codeboard?label=latest&color=f2ab74" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/macOS-arm64%20%7C%20x64-3a3d45" alt="macOS arm64 and x64">
  <img src="https://img.shields.io/badge/works%20with-Claude%20Code%20%7C%20Codex-3a3d45" alt="Works with Claude Code and Codex">
</p>

![Codeboard demo: a prompt answered like a chat, a question pinned to one line, a follow-up branching into a linked card, color-coded links, and the board zooming out](docs/demo.gif)

<p align="center"><a href="docs/demo.mp4">▶ Watch in full quality (MP4, 30 s)</a></p>

## Plan sideways, not down

Working with an AI agent today happens in a vertical thread. Every follow-up, clarifying question and side idea goes below the last one, so the decisions that matter scroll out of view and a long answer is hard to come back to.

Codeboard starts the same way. You prompt a card and your agent answers. The difference is what happens next:

- **Ask about one line.** Highlight any sentence, list item or table cell and ask about just that. The answer is pinned right there, so you never scroll back up or paste context into a new chat.
- **Branch a follow-up into its own card.** “Go deeper on this” turns a phrase into a new linked card that your agent fills in, beside the card it came from instead of below it.
- **See how ideas connect.** Select a card and everything linked to it lights up, color-coded by relationship (*part of*, *uses*, *leads to*, …).
- **Zoom out to the whole plan.** Screens, charts, timelines and live widgets all sit on one canvas.

Agents are getting very good at writing code. Deciding *what* to build, and keeping track of why, is still on you. Codeboard is where that planning happens.

## Requires Claude Code or Codex

Codeboard doesn't call a model API and has no account of its own. It runs the coding agent CLI you already use, with your existing sign-in and plan. **Install one and sign in before you open Codeboard:**

| Agent | Install | Then |
| --- | --- | --- |
| [Claude Code](https://docs.claude.com/en/docs/claude-code) | `npm install -g @anthropic-ai/claude-code` | Run `claude` once and sign in |
| [Codex CLI](https://github.com/openai/codex) | `npm install -g @openai/codex` | Run `codex` once and sign in |

Then choose **Add connection** at the bottom of the sidebar and pick a model. If you link a project to a code folder, the agent works in that folder: it can read, edit and create files and run commands there. Projects without a linked folder run read-only.

## Your plan lives next to your code

A project linked to a code folder keeps its boards in `<your-repo>/.codeboard/`. That folder carries its own `.gitignore`, so your plan sits beside the code without ever showing up in commits or diffs. Other projects are kept in `~/Library/Application Support/Codeboard`.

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

`npm test` runs the unit tests, and `npm run demo` re-records the demo above from the real app (needs ffmpeg).

</details>

## License

Codeboard is licensed under the [GNU Affero General Public License v3.0 or later](LICENSE).
Third-party components and their licenses, including SuperDoc (AGPL-3.0) for Word documents, are listed in
[THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
