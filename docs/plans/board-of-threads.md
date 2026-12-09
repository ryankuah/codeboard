# 0.6: A board of threads

Replaces living-answer.md. Kept deliberately simple.

## The idea

Each project is one free canvas. On it are **threads** (plain chats) and **artifacts** (documents,
plans, charts) that threads produce.

## The board

- One board per project. Scroll to pan, pinch or ⌘-scroll to zoom, drag empty space to pan.
- Right-click empty space → a new thread card with its message box open there.
- **Thread card**: title and the last line of the chat.
- **Artifact card**: title and a preview. The threads that made it sit under it.

## A thread

- Click a card → it zooms in to the full chat. Esc zooms back out. Drag a card to move it.
- A plain chat: you send, the agent replies, replies are appended. Nothing is rewritten.

## Forks

- Right-click a section of a reply → **Fork from here**.
- The fork opens as a column to the right, starting from the conversation up to that reply (sent as
  text into a fresh agent session). Forks of forks go further right; the view scrolls sideways.
- Forks are independent. Nothing flows back.

## Artifacts

- When the agent's reply is a document, plan or chart, it goes on the board as an artifact card above
  the thread.
- Click it → the artifact with its threads beside it (tabs, plus "New thread"). Asking for a change there
  makes the agent send the whole artifact again, which replaces the old one. Right-click a passage →
  **Ask about this**.

## Removed from 0.5

The living answer (editing the last reply, section ids, `(unchanged)`, changed markers), versions and
rewind, the asks list, the Questions window, auto/edit/question routing and the `MODE`/`NOTE` reply
format, run lanes, and importing 0.3 boards.

## Storage

One file per project: `<userData>/boards/<projectId>/board.json` holds its threads, forks and artifacts.
Each thread keeps its CLI session id, so a chat carries on after a restart. Old boards were cleared.

## Build order

1. Board, thread cards, right-click to start a thread, zoom in, plain chat.
2. Forks.
3. Artifacts.
