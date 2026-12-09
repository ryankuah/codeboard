# README recordings

The GIFs and MP4s in `docs/` are recorded from the real app, driven by a script and a scripted agent, so they can be
re-made whenever the UI changes.

```sh
npm run demo                      # build, then record every clip
npm run demo -- threads files     # just these
```

Needs `ffmpeg` and `sqlite3` on your PATH.

Each `record-<name>.mjs` seeds a throwaway project folder and board, launches Codeboard with the fake agent
(`tests/fake-agent.cjs`) running the matching script in `agents/`, then moves the mouse and types like a person while
frames are captured. The clip is cropped to the board and written to `docs/<name>.mp4` and `docs/<name>.gif`. If a
recording fails, a screenshot is saved to `docs/failure-<name>.png` (ignored by Git) and the project folder is kept
so you can look at it.

| Clip | Shows |
| --- | --- |
| `hero` | The whole loop on one board: build a waitlist form, previews reload, fork a question, a signups widget, sign up from the phone, deploy |
| `threads` | A live trace, then a fork from the reply opening as a subcard |
| `pull-out` | Drag a section of a reply out as a card, then drop it into another thread |
| `files` | Markdown, Word, spreadsheet, PDF and code cards, then an agent edits the essay |
| `previews` | Desktop and phone browsers and an iOS Simulator all update after one change |
| `widgets` | A widget built on the project's database, a deploy going live, a button that runs the tests |

## Recording `previews`

This one streams a real iOS Simulator, so set it up first:

1. Boot a simulator (an iPhone 17 matches the card's label) and note its UDID: `xcrun simctl list devices booted`.
2. Serve the demo site once and open it in the simulator's Safari:
   `node scripts/demo/site.mjs /tmp/orbit-site`, then open `http://localhost:5173`. Stop the server afterwards; the
   recording starts its own, and the open page reconnects to it on its own.
3. Record it: `CODEBOARD_DEMO_UDID=<udid> npm run demo -- previews`.

Without `CODEBOARD_DEMO_UDID`, `npm run demo` skips this clip.
