# Codeboard

> **Code is commoditized. Ideas are what matter.**

**Codeboard** is a local desktop workspace for thinking through, structuring, and pressure-testing software ideas on one spatial canvas—backed by plain Markdown folders and your favorite local coding agents (**Codex**, **Claude Code**, or **Google Antigravity**).

> **Work in progress:** Today, Codeboard focuses purely on the **planning layer**—turning rough ideas (or an existing codebase) into a clear, living tree of decisions before code gets written. Upcoming milestones will add features to **actually build the project** directly from the board, dispatch coding agents per node, and keep implementation aligned with your plan.

![Codeboard canvas](docs/images/canvas.png)

---

## Why Codeboard?

AI agents have made generating code cheap and fast. When typing code is no longer the bottleneck, the real leverage moves upstream:

- **Clarity of thought** — knowing what you're actually building and how its parts fit together.
- **Spotting contradictions early** — catching when a new idea conflicts with an existing decision before an agent writes thousands of lines in the wrong direction.
- **A living blueprint** — a single place where both humans and agents can read and refine the shape of a system without losing context inside endless chat threads.

Codeboard stores every planner as a real folder of `README.md` files on disk with its own git history. The canvas simply renders that folder—edit a file in your editor or ask your agent to update it, and the board updates live.

---

## How it works

### 1. Start a planner (from scratch or an existing folder)

Describe what you want to build—and optionally pick an existing local folder so the agent can ground the plan in your codebase.

![Create a new planner](docs/images/welcome.png)

### 2. Connect your agent & model

Choose **Codex**, **Claude Code**, or **Google Antigravity** in the bottom-left **Agent** panel, switch models at any time, or add custom CLI connections. Your active connection and model apply globally across every planner and chat.

![Agent connections](docs/images/connections.png)

### 3. Shape the structure together

Before writing a single plan file, Codeboard walks you through a guided split review. Compare alternative ways to organize your idea, edit child names, keep nodes as leaves, or ask the agent for another perspective.

![Guided tree setup](docs/images/setup.png)

### 4. Plan on one canvas

Once built, your plan lives on a zoomable tree canvas:

- **Every card is a folder + `README.md`** containing concise bullet notes and `?` open questions.
- **Global chat input** at the bottom routes new ideas, questions, and changes to the right place in your plan—or breaks growing details out into child nodes.
- **Right-click any card** to chat directly about that node, review changes, and accept them (or right-click empty canvas to create a new node).

![Node chat and review](docs/images/node-chat.png)

### 5. Catch contradictions before they silently overwrite your plan

When a new idea conflicts with something already decided in your plan, Codeboard snapshots and restores the plan folder, highlights the affected node, and asks you to choose before anything changes.

![Conflict resolution](docs/images/conflict.png)

---

## Plain Markdown, zero lock-in

Every planner lives on disk as a standard git-tracked folder (`plans/<planner-id>/`). Each node is a folder containing a `README.md`, and child nodes are subfolders:

```text
plans/<planner-id>/
├── README.md
├── catalog/
│   └── README.md
├── checkout/
│   ├── README.md
│   ├── cart/README.md
│   ├── payment/README.md
│   └── receipts/README.md
└── shared/
    └── payments/README.md
```

Each node file is lightweight and human-editable:

```markdown
---
uses: [shared/payments, catalog]
files: [app/checkout, lib/cart.ts]
ordered: true
---
# Checkout

- Cart to payment, for guests and signed-in shoppers
- Shipping address and method
- One gift card per order
- ? Do guests need an account to pay? — Yes / No
```

- Regular bullets (`- ...`) render as notes on the card.
- Question bullets (`- ? ... — Option A / Option B`) highlight undecided choices.
- Any edits made outside Codeboard reload automatically on the canvas.

---

## Roadmap

Codeboard is actively evolving:

- [x] Spatial tree canvas backed by git-versioned Markdown folders
- [x] Guided split workflow for new ideas and existing folders
- [x] Direct local agent connections (**Codex**, **Claude Code**, **Google Antigravity**) with global model switching
- [x] Conflict detection with automatic rollback and inline resolution
- [x] Right-click node chat, review highlights, and live file reload
- [ ] **Build from the board** — turn approved nodes into executable implementation runs
- [ ] **Agent execution tracking** — monitor progress, diffs, and verification per node
- [ ] **Plan ↔ code drift checks** — keep your board in sync as the codebase evolves

---

## Quick start

### Requirements

- **Node.js 24+** and `npm`
- At least one supported local agent CLI on your `PATH` (or configured via custom command in **Connections**):
  - **Codex** (`codex`)
  - **Claude Code** (`claude`)
  - **Google Antigravity** (`antigravity`, `agy`, or `gemini`)

### Run locally

```sh
npm install
npm start
```

### Tests & development

```sh
npm test              # Unit tests for plan filesystem, lead parsing, and runner
npm run build         # Type-check (tsc) and Vite bundle
npm run test:desktop  # Full Electron end-to-end suite (uses an in-memory fake agent)
```

For automated testing without calling external CLIs, set `CODEBOARD_AGENT=fake` (and optionally `CODEBOARD_DATA_DIR` to isolate app data).
