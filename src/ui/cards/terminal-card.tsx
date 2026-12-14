// Built-in Terminal card: a real shell on a pseudo-terminal (electron/terminal.cjs), shown with xterm.js. You type
// straight into it; agents run commands in it with the terminal_* tools and you watch them happen.
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { Eraser, Globe, Square, Terminal as TerminalIcon } from 'lucide-react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import { commandOf } from '../../core/drag'
import { terminalPropsOf } from '../../core/model'
import { selectDropTarget, useDropTarget } from '../drop-targets'
import { openExternalUrl, terminalBridge } from '../bridge'
import type { TerminalEvent } from '../bridge'
import { useSelectionMenu } from '../card-selection'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps, CardHeaderProps } from '../card-registry'

type TermUiState = {
  cwd: string
  running: boolean
  command: string
  exitCode: number | null
  exited: boolean
  /** The last few KB of output without escape codes, to offer "Open" for a dev server's localhost URL. */
  tail: string
}

const DEFAULT_TERM: TermUiState = { cwd: '', running: false, command: '', exitCode: null, exited: false, tail: '' }
const TAIL_CHARS = 6000

const termStates = new Map<string, TermUiState>()
const termListeners = new Map<string, Set<() => void>>()
const globalListeners = new Set<() => void>()
/** Live xterm views, fed every output event for their card. */
const outputSinks = new Map<string, Set<(ev: TerminalEvent) => void>>()

function emitTerm(id: string) {
  for (const fn of termListeners.get(id) ?? []) fn()
  for (const fn of globalListeners) fn()
}

function setTermState(id: string, fn: (prev: TermUiState) => TermUiState) {
  const prev = termStates.get(id) ?? DEFAULT_TERM
  const next = fn(prev)
  if (next === prev) return
  termStates.set(id, next)
  emitTerm(id)
}

const STRIP_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78DEHMc]/g

function appendTail(prev: string, chunk: string): string {
  const next = prev + chunk.replace(STRIP_ANSI_RE, '')
  return next.length > TAIL_CHARS ? next.slice(next.length - TAIL_CHARS) : next
}

let bridgeSubscribed = false
function ensureBridgeSubscription() {
  if (bridgeSubscribed || !terminalBridge.available()) return
  bridgeSubscribed = true
  terminalBridge.onEvent((ev) => {
    if (ev.type === 'output') {
      setTermState(ev.cardId, (prev) => ({ ...prev, tail: appendTail(prev.tail, ev.chunk) }))
    } else if (ev.type === 'state') {
      setTermState(ev.cardId, (prev) => ({
        ...prev,
        cwd: ev.cwd,
        running: ev.running,
        command: ev.command,
        exitCode: ev.exitCode,
        exited: ev.exited,
      }))
    } else if (ev.type === 'clear') {
      setTermState(ev.cardId, (prev) => ({ ...prev, tail: '' }))
    }
    for (const sink of outputSinks.get(ev.cardId) ?? []) sink(ev)
  })
}

export function useTerminalState(id: string): TermUiState {
  const subscribe = useCallback(
    (cb: () => void) => {
      let set = termListeners.get(id)
      if (!set) {
        set = new Set()
        termListeners.set(id, set)
      }
      set.add(cb)
      return () => {
        set!.delete(cb)
        if (!set!.size) termListeners.delete(id)
      }
    },
    [id],
  )
  return useSyncExternalStore(subscribe, () => termStates.get(id) ?? DEFAULT_TERM)
}

export function isTerminalRunning(id: string): boolean {
  return Boolean(termStates.get(id)?.running)
}

export function subscribeTerminals(cb: () => void): () => void {
  ensureBridgeSubscription()
  globalListeners.add(cb)
  return () => globalListeners.delete(cb)
}

const LOCAL_URL_RE = /(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/[^\s"'<>)]*)?)/g
const isLocalUrl = (url: string) => /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i.test(url)

function lastLocalUrl(text: string): string | undefined {
  let last: string | undefined
  for (const m of text.matchAll(LOCAL_URL_RE)) last = m[1]
  return last
}

// ─── xterm under a scaled board ──────────────────────────────────────────────

/**
 * Cards are drawn at the board's zoom with a CSS transform, but xterm maps mouse positions to cells in unscaled
 * pixels. While the board isn't at 100%, re-send mouse events over the terminal (and during a drag that started on
 * it) with their position mapped into the terminal's own pixels, so selection, links and clicks land on the right cell.
 */
function fixScaledMouse(host: HTMLElement, onPress: () => void): () => void {
  const fixed = new WeakSet<Event>()
  let dragging = false
  const handler = (e: MouseEvent) => {
    if (fixed.has(e)) return
    const target = e.target
    const inside = target instanceof Node && host.contains(target)
    if (e.type === 'mousedown') dragging = inside && e.button === 0
    if (!inside && !dragging) return
    if (e.type === 'mouseup') dragging = false
    const screen = host.querySelector<HTMLElement>('.xterm-screen') ?? host
    const r = screen.getBoundingClientRect()
    const s = screen.offsetWidth ? r.width / screen.offsetWidth : 1
    if (!s || Math.abs(s - 1) < 0.002) return
    e.stopImmediatePropagation()
    // Keep the browser from moving focus off xterm's input; xterm gets the corrected press instead.
    if (e.type === 'mousedown') e.preventDefault()
    const copy = new MouseEvent(e.type, {
      bubbles: e.bubbles,
      cancelable: e.cancelable,
      composed: e.composed,
      view: e.view,
      detail: e.detail,
      screenX: e.screenX,
      screenY: e.screenY,
      clientX: r.left + (e.clientX - r.left) / s,
      clientY: r.top + (e.clientY - r.top) / s,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
      button: e.button,
      buttons: e.buttons,
      relatedTarget: e.relatedTarget,
    })
    fixed.add(copy)
    ;(target instanceof EventTarget ? target : host).dispatchEvent(copy)
    if (e.type === 'mousedown' && inside) onPress()
  }
  const types = ['mousedown', 'mousemove', 'mouseup', 'click', 'dblclick', 'contextmenu', 'auxclick'] as const
  for (const t of types) window.addEventListener(t, handler, true)
  return () => {
    for (const t of types) window.removeEventListener(t, handler, true)
  }
}

const THEME = {
  background: '#101216',
  foreground: '#e4e6ed',
  cursor: '#f2ab74',
  cursorAccent: '#101216',
  selectionBackground: 'rgba(242, 171, 116, 0.32)',
  black: '#5c6370',
  red: '#e5736b',
  green: '#7fb685',
  yellow: '#f2ab74',
  blue: '#6cb8f0',
  magenta: '#c89bf2',
  cyan: '#56b6c2',
  white: '#eceef2',
  brightBlack: '#7f848e',
  brightRed: '#f08c85',
  brightGreen: '#98c99d',
  brightYellow: '#f7c497',
  brightBlue: '#8cc9f5',
  brightMagenta: '#d7b4f7',
  brightCyan: '#78cdd6',
  brightWhite: '#ffffff',
}

// ─── Header actions ──────────────────────────────────────────────────────────

function TerminalHeaderActions({ card, actions }: CardHeaderProps) {
  const ui = useTerminalState(card.id)
  const localUrl = useMemo(() => lastLocalUrl(ui.tail), [ui.tail])
  return (
    <>
      {localUrl && actions.openBrowserUrl && (
        <button
          type="button"
          className="rf-pill-btn"
          title={`Open ${localUrl} in a Browser card`}
          onClick={() => actions.openBrowserUrl?.(localUrl, card.id)}
        >
          <Globe size={11} />
          <span>Open</span>
        </button>
      )}
      {ui.running && (
        <button
          type="button"
          className="rf-pill-btn terminal-stop-btn"
          aria-label="Stop running command"
          title={ui.command ? `Interrupt ${ui.command} (Ctrl+C)` : 'Interrupt (Ctrl+C)'}
          onClick={() => void terminalBridge.interrupt(card.id).catch(() => {})}
        >
          <Square size={10} />
          <span>Stop</span>
        </button>
      )}
      <button
        type="button"
        className="iconbtn"
        aria-label="Clear terminal"
        title="Clear"
        onClick={() => void terminalBridge.clear(card.id).catch(() => {})}
      >
        <Eraser size={12} />
      </button>
    </>
  )
}

// ─── Terminal Body ───────────────────────────────────────────────────────────

function TerminalCardBody({ card, codebasePath, active, autoFocus, actions }: CardBodyProps) {
  const tp = terminalPropsOf(card)
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const selectionMenu = useSelectionMenu(() => termRef.current?.getSelection())
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const initialCwd = tp.cwd || codebasePath || ''
  const initialCommand = tp.command
  const initialDraft = tp.draft
  // A shell command dragged out of a reply lands at the prompt; you press Enter to run it.
  useDropTarget(card.id, {
    accepts: (p) =>
      terminalBridge.available() && p.kind === 'content' && p.content.type === 'code' && p.content.shell ? `Paste into ${card.title}` : null,
    drop: (p) => {
      if (p.kind !== 'content' || p.content.type !== 'code') return
      selectDropTarget(card.id)
      void terminalBridge.paste(card.id, commandOf(p.content), initialCwd).catch(() => {})
      window.setTimeout(() => termRef.current?.focus(), 60)
    },
  })

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    ensureBridgeSubscription()
    const term = new Terminal({
      theme: THEME,
      fontFamily: "'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize: 12,
      lineHeight: 1.25,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      // The board draws its own focus ring; xterm's accessibility tree isn't needed inside a scaled card.
      screenReaderMode: false,
    })
    termRef.current = term
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(
      new WebLinksAddon((event, uri) => {
        event.preventDefault()
        if (isLocalUrl(uri) && actionsRef.current.openBrowserUrl) actionsRef.current.openBrowserUrl(uri, card.id)
        else void openExternalUrl(uri)
      }),
    )
    term.open(host)

    if (!terminalBridge.available()) {
      term.write('\x1b[90mThe terminal needs the desktop app.\x1b[0m\r\n')
      return () => {
        term.dispose()
        termRef.current = null
      }
    }

    let disposed = false
    // Output that arrives before the session snapshot is held, then lined up against the snapshot's seq.
    let seq = -1
    const queued: TerminalEvent[] = []
    const apply = (ev: TerminalEvent) => {
      if (ev.type === 'clear') {
        term.clear()
        return
      }
      if (ev.type !== 'output') return
      const start = ev.end - ev.chunk.length
      if (ev.end <= seq) return
      term.write(start < seq ? ev.chunk.slice(seq - start) : ev.chunk)
      seq = ev.end
    }
    const sink = (ev: TerminalEvent) => {
      if (seq < 0) queued.push(ev)
      else apply(ev)
    }
    let sinks = outputSinks.get(card.id)
    if (!sinks) outputSinks.set(card.id, (sinks = new Set()))
    sinks.add(sink)

    const fitNow = () => {
      if (!host.offsetWidth || !host.offsetHeight) return
      try {
        fit.fit()
      } catch {
        /* not laid out yet */
      }
    }
    fitNow()

    void terminalBridge
      .ensure(card.id, initialCwd, { cols: term.cols, rows: term.rows })
      .then((snap) => {
        if (disposed) return
        setTermState(card.id, (prev) => ({
          ...prev,
          cwd: snap.cwd,
          running: snap.running,
          command: snap.command,
          exitCode: snap.exitCode,
          exited: snap.exited,
          tail: appendTail('', snap.buffer.slice(-TAIL_CHARS)),
        }))
        if (snap.buffer) term.write(snap.buffer)
        seq = snap.seq
        for (const ev of queued.splice(0)) apply(ev)
        // A terminal created with a command (e.g. from a dev-server button) runs it once, in a fresh session.
        if (initialCommand && snap.seq === 0) void terminalBridge.run(card.id, initialCommand).catch(() => {})
        // A dropped command waits at the prompt for you to press Enter; it's placed once.
        if (initialDraft && !initialCommand) {
          actionsRef.current.updateCardProps(card.id, { draft: undefined })
          void terminalBridge.paste(card.id, initialDraft, initialCwd).catch(() => {})
          term.focus()
        }
      })
      .catch((e) => {
        if (!disposed) term.write(`\x1b[31m${e instanceof Error ? e.message : String(e)}\x1b[0m\r\n`)
      })

    const dataSub = term.onData((data) => void terminalBridge.write(card.id, data).catch(() => {}))
    let resizeTimer = 0
    const resizeSub = term.onResize(({ cols, rows }) => {
      window.clearTimeout(resizeTimer)
      resizeTimer = window.setTimeout(() => void terminalBridge.resize(card.id, cols, rows).catch(() => {}), 60)
    })
    const ro = new ResizeObserver(() => fitNow())
    ro.observe(host)
    // xterm measures its cell from the font; measure again once IBM Plex Mono has loaded.
    void document.fonts?.load("12px 'IBM Plex Mono'").then(() => {
      if (disposed) return
      term.options.fontFamily = "'IBM Plex Mono', ui-monospace, Menlo, monospace"
      fitNow()
    })
    // The wheel scrolls the scrollback; the board decides per gesture whether it reaches here (see canvas.tsx).
    const unfixMouse = fixScaledMouse(host, () => term.focus())

    return () => {
      disposed = true
      sinks!.delete(sink)
      if (!sinks!.size) outputSinks.delete(card.id)
      window.clearTimeout(resizeTimer)
      ro.disconnect()
      unfixMouse()
      dataSub.dispose()
      resizeSub.dispose()
      term.dispose()
      termRef.current = null
    }
    // The session is keyed by card id; cwd and command only matter when it is first created.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card.id])

  useEffect(() => {
    if (!active || !autoFocus) return
    const t = window.setTimeout(() => termRef.current?.focus(), 30)
    return () => window.clearTimeout(t)
  }, [active, autoFocus])

  return (
    <div
      className="terminal-card nodrag nowheel"
      onContextMenuCapture={selectionMenu}
      aria-label={card.title}
      // Keys typed into the terminal belong to the shell, not the board's shortcuts.
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div ref={hostRef} className="terminal-xterm" />
    </div>
  )
}

registerCardUI({
  kind: 'terminal',
  addMenu: { label: 'Terminal', hint: 'Shell in the project folder', order: 20, keywords: 'shell command' },
  iconClass: 'terminal',
  icon: (size = 13) => <TerminalIcon size={size} className="item-icon terminal" />,
  HeaderActions: TerminalHeaderActions,
  Body: TerminalCardBody,
})
