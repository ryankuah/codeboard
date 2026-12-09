# Board of frames

Builds on board-of-threads.md and the element work (HTML elements, images, videos, drawings, references,
repo-backed projects, the sidebar list of elements). It replaces the small cards and the views that open
over the board.

## The idea

Every element on the board is a **frame the size of the editor window**, showing its real content.
There is no separate "open" view: opening a thread is zooming in until its frame fills the window, and
pinching out is going back to the board. A fork is the next frame to the right, so following up is
scrolling sideways across the board.

## Frames

- Every frame has the same fixed size in board units: 1100 × 800. Zooming in fits the frame to the
  window, so resizing the window never moves anything on the board.
- Frame kinds:
  - **Thread**: the chat (messages and message box), exactly as it looks today when opened.
  - **Element** (document, HTML element, image, video): the side-by-side editing view. The element is on
    the left (about 60%), and its threads are tabs on the right with a "New thread" button. If it has no
    thread yet, the right side is just a message box.
- Documents are always shown as a full page, never a clipped preview. They scroll inside their half.
- Drawings stay as free shapes on the board, not frames.

## Zoom

- **Board zoom** (zoomed out): frames show their real content, scaled down, and don't respond to
  clicks, typing or scrolling. Click a frame to zoom into it. Drag a frame to move it. Scroll pans the
  board, and pinch or ⌘-scroll zooms.
- **Focused** (a frame fills the window): the frame is fully interactive. Scrolling up and down scrolls
  inside it. Pinching zooms the board. Pinching out past about 85% of the fitted size goes back to
  board zoom. Esc goes back to board zoom too.
- Below about 35% scale, each frame also shows a large title over its content so the board stays readable.
- Zooming in and out animates the camera (about 280 ms). There is no fade to another screen.
- The sidebar list of threads and elements zooms to the frame when an item is clicked.
- Right-clicking empty space creates a thread frame there and zooms straight into it, with the message
  box focused. If you leave without sending anything, the empty frame is removed.

## Rows: forks sit to the right

- A thread or element and its forks form a row. Forks are placed to the right of their root, in the
  order they were made, with a gap of about 80. A fork of a fork goes in the same row, after its parent.
- Forks have no position of their own. The row is laid out from the root's position, and dragging the
  root moves the whole row.
- When focused, a horizontal swipe (or ←/→) snaps to the neighbouring frame in the row. "Fork from
  here" creates the fork and pans to it.
- Forks of an element's threads go in the element's row.

## Threads that write elements

- When a thread's reply writes a document or HTML element, that thread's frame turns into the element
  frame in place. The element appears on the left, and the chat moves to the right as its first tab.
  If the camera is focused on it, it stays focused.
- Threads attached to an element have no frame or position of their own. They live in the element's tabs.

## Data model

- `Thread.x/y` and `Artifact.x/y` are the frame's top-left corner. `w`/`h` are dropped, since every
  frame is the same size.
- Forks and attached threads keep no position. They are laid out from their root.
- No migration is needed beyond ignoring `w`/`h`.

## Performance

- Frames well outside the window, or below about 20% scale, render only their title and background.
- HTML element iframes unmount when their frame is far off screen. They restore their state from
  `codeboard.state` when they mount again.

## Removed

The small thread and artifact cards, card snippets, the small thread cards stacked under artifacts,
`ThreadView`/`ArtifactView` as overlays (their contents become frame bodies), and the zoom-then-open
handoff.

## Build order

1. Camera: zoom to fit a frame, pinch-out threshold back to board zoom, Esc, the animation, and the
   large titles at low zoom.
2. Thread frames replace the cards, and the overlays are removed. Frames are inert at board zoom and
   interactive when focused.
3. Rows: fork layout, dragging the root moves the row, sideways swipe and ←/→, and "Fork from here"
   pans to the fork.
4. Element frames: the side-by-side layout for documents, HTML elements, images and videos, and a
   thread that writes an element turning into its frame.
5. Sidebar items zoom to their frame, and right-clicking creates a frame and zooms in.
6. Update the desktop test: open by zooming, pinch out, fork then swipe, a thread turning into a document
   frame, and positions persisting after a restart.
