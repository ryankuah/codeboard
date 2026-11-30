# Codeboard

Codeboard is a desktop app for working out what you want to build. Describe an idea in your own words, and an AI planner helps you turn it into trees of decisions you can explore and revise on one canvas.

We built Codeboard around the belief that as language models get better at writing code, the idea matters more. A model can build a button that says “I’ll take it.” You still have to decide what tapping it means. Does it ask the owner for permission, or does the item immediately belong to the person who tapped? Codeboard helps you work through questions like that and remember the answers as the project grows.

## An example

Imagine a neighborhood swap shelf for books and board games. You decide that anyone picking up an item needs a yes from the person who listed it. Later, you have another idea.

> For Friday book night, I’d love a button that says “I’ll take it.” Tap it and the book is yours right away.

The planner points back to the pickup rule and asks how the two should fit together. You decide that Friday book night gets an exception. Books on other days and all board games still need approval.

Clicking **Approval before pickup** shows everywhere that rule reaches. Books and board games inherit it, and Friday book night changes it. The app’s screens have their own tree, and the page that asks for approval stays in view too.

![The Swap shelf canvas filtered by its pickup approval rule. Books and board games inherit the rule, Friday book night overrides it, and the Item page in a separate Screens tree is linked to it.](docs/images/swap-shelf-canvas.png)

## How it works

- **Start with a blank tree.** Give it a subject, such as game design, story lore, or architecture. A project can hold several trees side by side on one canvas. Create one from the sidebar or ask the planner for it. You can start planning before you have a codebase.
- **Think out loud.** Add something you forgot, change your mind, or ask what you might be missing. You can keep talking while the planner works. Corrections steer the relevant request, dependent questions wait for its answer, and separate ideas run in parallel.
- **Keep shared decisions in one place.** When the same rule turns up in several branches, the planner asks whether it should become a shared default. Each child can record what differs. The planner follows links across trees when checking what a change would affect.
- **Filter by a rule.** Every card shows its sections. Click one to see only the nodes it applies to, in every tree. Select several to see them together.
- **See what connects.** Each node has one home. Select a card, and lines show what it connects to in every tree while the rest fades. A screen can point at the rule it shows without copying it.
- **Zoom out.** A project opens with the whole canvas in view. Cards shrink to their titles and section names, which still filter.
- **Review suggestions and conflicts.** Questions and answers appear in **Chat**. A separate panel shows working requests and groups proposed edits by request. Click an edit to visit its node. If it conflicts with an earlier decision, follow the link to that rule and choose a resolution or write your own. **Apply changes** saves the edits you reviewed. Other proposals stay ready unless something they rely on changed.

## Install on macOS

Download the DMG for your Mac from [GitHub Releases](https://github.com/ryankuah/codeboard/releases/latest). Choose **arm64** for Apple Silicon or **x64** for Intel. Open the disk image and drag **Codeboard** into **Applications**. The latest release can be behind this README. To use the newest changes, run Codeboard from source.

The app uses Git and a local agent CLI. Install Git and a supported agent CLI. Choose **Add connection**, select your provider, and finish sign-in if prompted. Codeboard reuses your CLI’s existing sign-in when available. Codeboard checks for updates when it opens. You can also choose **Help → Check for Updates…**.

## Run from source

From a checkout of this repository, install Node.js 24 or later, Git, and one supported agent CLI (Codex, Claude Code, or Google Antigravity). Start the app with these commands.

```sh
npm install
npm start
```

Choose **Create first tree**, give it a name, and use **Add connection** to choose your provider and model. Open **Planner** and describe what you have in mind.

Codeboard stores your plan locally as Markdown. Each node has a `README.md`, nested folders define the tree, and Git snapshots preserve the plan’s history.

## Development

```sh
npm test              # Unit tests
npm run build         # Type-check and build the app
npm run test:desktop  # Electron tests with a temporary profile and scripted provider
```

### Build a macOS release

On a Mac with a Developer ID Application certificate, set `APPLE_KEYCHAIN_PROFILE` to your saved `notarytool` profile and run `npm run dist:mac`. The build signs and notarizes both architectures. It writes the drag-to-install DMGs, the updater ZIPs and their blockmaps, and `latest-mac.yml` to `release/`. Publish those files together on the GitHub release tagged `v<package version>` so installed copies can find the update.
