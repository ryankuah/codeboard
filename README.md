# Codeboard

Codeboard is a desktop app for working out what you want to build. Describe an idea in your own words, and an AI planner helps you turn it into nodes and the relationships between them, which you explore and revise on one canvas.

We built Codeboard around the belief that as language models get better at writing code, the idea matters more. A model can build a button that says “I’ll take it.” You still have to decide what tapping it means. Does it ask the owner for permission, or does the item immediately belong to the person who tapped? Codeboard helps you work through questions like that and remember the answers as the project grows.

## An example

Imagine a life simulation game. **Life** is the first node. Under it, **Phases of life** lists Toddler stage, and **Game systems** lists the Board and Events. Toddler stage has **Story arcs**: choose your name, pick a blankie in your favourite colour, first words and so on. Picking a blankie links to the Blankie under **Inventory**, with a note that it is added to your items.

Each relationship is a category, never a verb. Inventory is a node too, so you can open it and see every node that puts something in your inventory: the Board, Favourite colour, Choose favourite toy and Parents give a book.

![The Life board with Toddler stage's story arcs open. Favourite colour links to Blankie under Inventory, and the Inventory node lists every node that uses it.](docs/images/life-board.png)

## How it works

- **Nodes and relationships.** A node has a title, a description and notes. Each of its relationships is a named category, such as Story arcs or Game systems, with a line on what it means for that node and the nodes it links to. Any node can link to any other.
- **Categories are nodes.** A relationship is named after a node. Open that node to see every node that uses it, so Story arcs shows each phase's arcs and Inventory shows everything that adds an item.
- **Build the view as you look.** The canvas starts with the nodes nothing links to, with every section closed. Click a section to bring out the nodes it links to. The same node can show up in several places, and selecting one marks every copy. The tree is rebuilt fresh each time you open the project.
- **A free canvas.** Scroll or swipe with two fingers to pan in any direction, drag the empty background, and pinch or hold ⌘/Ctrl while scrolling to zoom at the pointer. There are no edges.
- **Edit by hand.** **New node** adds a node on its own. Select a card to **Edit** its Markdown or add a **Relationship**, and use **+** on a section to add a node to it. Typing an existing title links that node instead of making a new one. Renaming a node updates every link to it, and deleting one removes its links.
- **Think out loud.** Right-click a card to ask about that node, or right-click the empty board to ask about the whole plan. Press **/** to ask about the selected card. Turn on **New node** in that box to describe a node linked from the card. Add something you forgot, change your mind, or ask what you might be missing. You can keep talking while the planner works. Corrections steer the relevant request, dependent questions wait for its answer, and separate ideas run in parallel.
- **Planner activity.** A see-through panel at the top left of the board shows the requests being worked on. Expand it to see every request with its answer, suggestions and conflicts. Select a request to mark every node it changed on the board. Press Escape to clear the marks.
- **Nothing is inherited.** A node that uses something links to it. The planner follows links in both directions when checking what a change would affect.
- **Zoom out.** Below half size, cards shrink to their titles and section names, which still open.
- **Show it.** Drop, paste or choose an image for a card, or ask the planner for a chart, flow or mockup. Visuals are small HTML pages that run on the card without network access. Select the card to use one, or enlarge it.
- **Review suggestions on the board.** The planner's suggestions appear on the board where they would go: new nodes in green, changes in blue, removals in red, each with **Accept** and **Reject**. Edits that only work together, such as a new node and the link to it, are accepted or rejected together. Answers and conflicts appear in the planner activity. For a conflict with an earlier decision, choose a resolution or write your own, then **Update proposal**. Other proposals stay ready unless something they rely on changed.

## Install on macOS

Download the DMG for your Mac from [GitHub Releases](https://github.com/ryankuah/codeboard/releases/latest). Choose **arm64** for Apple Silicon or **x64** for Intel. Open the disk image and drag **Codeboard** into **Applications**. The latest release can be behind this README. To use the newest changes, run Codeboard from source.

The app uses Git and a local agent CLI. Install Git and a supported agent CLI. Choose **Add connection**, select your provider, and finish sign-in if prompted. Codeboard reuses your CLI’s existing sign-in when available. Codeboard checks for updates when it opens. You can also choose **Help → Check for Updates…**.

## Run from source

From a checkout of this repository, install Node.js 24 or later, Git, and one supported agent CLI (Codex, Claude Code, or Google Antigravity). Start the app with these commands.

```sh
npm install
npm start
```

Choose **Create first node**, give it a name, and use **Add connection** to choose your provider and model. Open **Planner** and describe what you have in mind.

Codeboard stores your plan locally as Markdown. Each node is a folder with a `README.md`, and every `##` heading other than Notes is a relationship listing the nodes it links to. Images and HTML visuals sit beside the README, and Git snapshots preserve the plan’s history.

### Plans inside a project

A plan can live in the `.codeboard` folder of the code it describes, so it is committed with that code. Link a project by adding its folder to `projects.json` in the app’s data folder (`~/Library/Application Support/Codeboard` on macOS), keyed by the project’s id:

```json
{ "5f0e87a0-13d1-4e1c-8fec-a0deccc878ac": "/path/to/your/project" }
```

The plan’s snapshot history stays in the app’s data folder, so it never adds commits to your project.

A linked plan shows whether each node has been built. A teal stripe means implemented, amber means the node changed since it was implemented, and violet means it has not been implemented. Select a card and choose **Implemented** when its code is done, or **Mark all implemented**. The record is `.codeboard/implemented.json`, which maps each node folder to the `git hash-object` id its README had when it was built. A coding agent can update that file when it finishes a node.

## Development

```sh
npm test              # Unit tests
npm run build         # Type-check and build the app
npm run test:desktop  # Electron tests with a temporary profile and scripted provider
```

### Build a macOS release

On a Mac with a Developer ID Application certificate, set `APPLE_KEYCHAIN_PROFILE` to your saved `notarytool` profile and run `npm run dist:mac`. The build signs and notarizes both architectures. It writes the drag-to-install DMGs, the updater ZIPs and their blockmaps, and `latest-mac.yml` to `release/`. Publish those files together on the GitHub release tagged `v<package version>` so installed copies can find the update.
