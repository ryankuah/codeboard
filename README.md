# Codeboard

**Codeboard is a planning board for software ideas, so your plan isn't spread across chat threads.** Every part of a plan is a card on one open canvas. Cards link to each other by relationship. The coding agent you already use writes, edits and answers questions about any card, or any sentence in one. When you're ready to build, the plan is laid out in one place and hasn't scrolled away.

![Codeboard demo: prompting a card, asking about a highlighted phrase, color-coded relationships, and a board filling with screens and charts](docs/demo.gif)

▶ [Watch the full-quality demo (MP4, 40 s)](docs/demo.mp4)

## Why Codeboard

**The code isn't the hard part anymore. The idea is.** Language models are getting very good at writing code. A model can build a button that says “I’ll take it” in seconds, but deciding what tapping it *means* is still up to you. Does it ask the owner first, or is the item claimed on the spot? What happens if the owner never replies? Who gets told? Those decisions are the product. Codeboard is where you work them out, keep them, and see how they connect.

**Chat threads are the wrong shape for planning.** In a thread, decisions scroll out of view, every new idea starts over in a new conversation, and it's hard to keep track of a long AI response. Codeboard keeps each idea as a card, links it to whatever it affects, and keeps the AI's answers next to the text they're about.

**Ask about one part, quickly.** Highlight any sentence, table cell or list item and ask about just that. The answer is pinned right there as a purple highlight you can reopen and follow up on later. You don't need to scroll back, re-paste context, or start a new thread.

**Your ideas, organized as you go.** Link cards with relationships like *part of*, *is a*, *uses* or *leads to*. Select a card and every connected card lights up, color-coded by relationship. Tags are worked out from those links. For example, a card that is *part of* Toddler Stage and *is a* Event is tagged **Toddler Event**.

## What you can do

- **Prompt any card like your coding agent.** Select a card and type in the AI bar under it. There's one prompt box, and Codeboard works out what you want: questions get answers in the card's prompt history, and requests like “add a table of states” or “give me a list of all the events” edit the board. AI-written text types itself into the card, and new cards pop in beside it.
- **Highlight and ask.** Right-click selected text and choose **Ask AI…**. The answer is pinned where you asked, with follow-ups in the same window. **Develop into new card (AI)** turns the selected phrase into a linked card and fills it in.
- **Link and relate.** Turn text into a blue link to another card, with a named relationship. Click it to open the card in a movable preview window, or jump to it.
- **Cards that hold anything, editable in place.** Double-click to edit text, headings, lists and tables directly, with no Markdown to manage. Add images and videos, or ask for bar charts, timelines, flows, or live HTML/API widgets that run inside the card.
- **A free canvas.** Pan, zoom, and double-click empty space to add a card. **New card** in the top-right does the same.
- **Projects and boards.** Group boards under projects in the sidebar. Right-click a project to **Open folder**, **Set folder…**, **Rename** or **Delete** it.
- **Nothing gets lost.** Every AI change keeps a **Restore** point in the card's prompt history. Archived cards can be restored from the **Archive** drawer. Empty cards are deleted rather than archived.

## Requirements: Codex or Claude Code

**Codeboard runs the coding agent CLI you already have, so install one before you start.** It never calls a model API itself, and it has no account or API key of its own. It starts your local CLI and uses your existing sign-in, plan and model choices.

| Agent | Install | Then |
| --- | --- | --- |
| [Codex CLI](https://github.com/openai/codex) | `npm install -g @openai/codex` | Run `codex` once and sign in |
| [Claude Code](https://docs.claude.com/en/docs/claude-code) | `npm install -g @anthropic-ai/claude-code` | Run `claude` once and sign in |

In Codeboard, choose **Add connection** at the bottom of the sidebar, pick your agent, and choose a model. When a project is linked to a code folder, the agent can **read** that code to inform its answers. It runs read-only (Codex in its `read-only` sandbox, and Claude Code limited to read, glob and grep), so it never changes your code.

## Install on macOS

Download the DMG for your Mac from [GitHub Releases](https://github.com/ryankuah/codeboard/releases/latest). Choose **arm64** for Apple Silicon or **x64** for Intel. Open it and drag **Codeboard** into **Applications**. Codeboard checks for updates when it opens, and you can also choose **Help → Check for Updates…**.

## Run from source

Install Node.js 24 or later and one of the agent CLIs above, then run:

```sh
npm install
npm start
```

## Where your boards live

Boards are saved as JSON with their images and videos next to them:

- **Projects linked to a code folder** keep their boards inside that folder, at `<your-repo>/.codeboard/boards/<board>/`. The `.codeboard` folder contains its own `.gitignore` (`*`), so **Git never tracks it**. Your plan sits beside the code it describes and never shows up in commits or diffs. Set or change the folder by right-clicking the project. Boards move with it.
- **Other projects** keep their boards in the app's data folder (`~/Library/Application Support/Codeboard/boards` on macOS).

Click the folder pill at the bottom of the sidebar to open the current board's folder in Finder.

## Development

```sh
npm test              # Unit tests
npm run build         # Type-check and build the app
npm run test:desktop  # Electron end-to-end test with a temporary profile and a scripted agent
npm run demo          # Re-record docs/demo.mp4 and docs/demo.gif (needs ffmpeg)
```

The demo is recorded from the real app, driven by Playwright with scripted AI replies from [`scripts/demo/agent-script.cjs`](scripts/demo/agent-script.cjs).

### Build a macOS release

On a Mac with a Developer ID Application certificate, set `APPLE_KEYCHAIN_PROFILE` to your saved `notarytool` profile and run `npm run dist:mac`. This signs and notarizes both architectures and writes the DMGs, the updater ZIPs with their blockmaps, and `latest-mac.yml` to `release/`. Upload all of them to the GitHub release tagged `v<package version>` so installed copies can find the update.
