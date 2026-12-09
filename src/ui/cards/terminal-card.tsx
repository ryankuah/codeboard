// Built-in Terminal card: persistent shell command runner with ANSI color output,
// Ctrl+C process-group interrupt, command history, and clickable localhost URL detection.
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { CornerDownLeft, Globe, Square, Terminal, Trash2 } from 'lucide-react'
import { terminalPropsOf } from '../../core/model'
import { terminalBridge } from '../bridge'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps, CardHeaderProps } from '../card-registry'
import { focusSoon } from '../chat'

type TermUiState = {
  cwd: string
  running: boolean
  command: string
  exitCode: number | null
  output: string
}

const DEFAULT_TERM: TermUiState = {
  cwd: '',
  running: false,
  command: '',
  exitCode: null,
  output: '',
}

const termStates = new Map<string, TermUiState>()
const termListeners = new Map<string, Set<() => void>>()
const globalListeners = new Set<() => void>()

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

let bridgeSubscribed = false
function ensureBridgeSubscription() {
  if (bridgeSubscribed || !terminalBridge.available()) return
  bridgeSubscribed = true
  terminalBridge.onEvent((ev) => {
    if (ev.type === 'output') {
      setTermState(ev.cardId, (prev) => {
        const nextOut = prev.output + ev.chunk
        return { ...prev, output: nextOut.length > 120_000 ? nextOut.slice(nextOut.length - 120_000) : nextOut }
      })
    } else if (ev.type === 'state') {
      setTermState(ev.cardId, (prev) => ({
        ...prev,
        cwd: ev.cwd,
        running: ev.running,
        command: ev.command,
        exitCode: ev.exitCode,
      }))
    } else if (ev.type === 'clear') {
      setTermState(ev.cardId, (prev) => ({ ...prev, output: '' }))
    }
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
  globalListeners.add(cb)
  return () => globalListeners.delete(cb)
}

// ─── Minimal ANSI SGR + URL renderer ─────────────────────────────────────────

const ANSI_COLORS: Record<number, string> = {
  30: '#5c6370',
  31: '#e5736b',
  32: '#7fb685',
  33: '#f2ab74',
  34: '#6cb8f0',
  35: '#c89bf2',
  36: '#56b6c2',
  37: '#eceef2',
  90: '#7f848e',
  91: '#f08c85',
  92: '#98c99d',
  93: '#f7c497',
  94: '#8cc9f5',
  95: '#d7b4f7',
  96: '#78cdd6',
  97: '#ffffff',
}

type AnsiSpan = { text: string; color?: string; bold?: boolean; dim?: boolean }

function parseAnsi(input: string): AnsiSpan[] {
  const clean = input.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const spans: AnsiSpan[] = []
  // Strip non-SGR escape sequences, parse SGR (\x1b[...m).
  const re = /\x1b\[([0-9;]*)m|\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
  let last = 0
  let color: string | undefined
  let bold = false
  let dim = false
  let m: RegExpExecArray | null
  while ((m = re.exec(clean)) !== null) {
    if (m.index > last) {
      spans.push({ text: clean.slice(last, m.index), color, bold, dim })
    }
    if (m[1] !== undefined) {
      const codes = m[1] ? m[1].split(';').map(Number) : [0]
      for (const code of codes) {
        if (code === 0) {
          color = undefined
          bold = false
          dim = false
        } else if (code === 1) {
          bold = true
        } else if (code === 2) {
          dim = true
        } else if (code === 22) {
          bold = false
          dim = false
        } else if (code === 39) {
          color = undefined
        } else if (ANSI_COLORS[code]) {
          color = ANSI_COLORS[code]
        }
      }
    }
    last = re.lastIndex
  }
  if (last < clean.length) spans.push({ text: clean.slice(last), color, bold, dim })
  return spans
}

const URL_RE = /(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/[^\s"'<>)]*)?)/g

const STRIP_ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

function extractLastLocalUrl(output: string): string | undefined {
  const stripped = output.replace(STRIP_ANSI_RE, '')
  let last: string | undefined
  for (const m of stripped.matchAll(URL_RE)) last = m[1]
  return last
}

// ─── Header actions ──────────────────────────────────────────────────────────

function TerminalHeaderActions({ card, actions }: CardHeaderProps) {
  const ui = useTerminalState(card.id)
  const localUrl = useMemo(() => extractLastLocalUrl(ui.output), [ui.output])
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
          title="Interrupt (Ctrl+C)"
          onClick={() => void terminalBridge.interrupt(card.id).catch(() => {})}
        >
          <Square size={10} />
          <span>Stop</span>
        </button>
      )}
      <button
        type="button"
        className="iconbtn"
        aria-label="Clear terminal output"
        title="Clear output"
        onClick={() => {
          if (terminalBridge.available()) void terminalBridge.clear(card.id).catch(() => {})
          else setTermState(card.id, (prev) => ({ ...prev, output: '' }))
        }}
      >
        <Trash2 size={12} />
      </button>
    </>
  )
}

// ─── Terminal Body ───────────────────────────────────────────────────────────

function TerminalCardBody({ card, codebasePath, active, autoFocus, actions }: CardBodyProps) {
  const tp = terminalPropsOf(card)
  const ui = useTerminalState(card.id)
  const [draft, setDraft] = useState('')
  const [history, setHistory] = useState<string[]>([])
  const [histIdx, setHistIdx] = useState(-1)
  const [error, setError] = useState('')
  const outRef = useRef<HTMLPreElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const ranInitial = useRef(false)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const initialCwd = tp.cwd || codebasePath || ''

  useEffect(() => {
    ensureBridgeSubscription()
    if (!terminalBridge.available()) return
    let alive = true
    void terminalBridge
      .ensure(card.id, initialCwd)
      .then((snap) => {
        if (!alive) return
        setTermState(card.id, () => ({
          cwd: snap.cwd || initialCwd,
          running: snap.running,
          command: snap.command || '',
          exitCode: snap.exitCode ?? null,
          output: snap.output || '',
        }))
        if (tp.command && !ranInitial.current && !snap.running && !snap.output) {
          ranInitial.current = true
          void terminalBridge.run(card.id, tp.command, snap.cwd || initialCwd).catch(() => {})
        }
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [card.id, initialCwd, tp.command])

  useEffect(() => {
    if (outRef.current) outRef.current.scrollTop = outRef.current.scrollHeight
  }, [ui.output])

  useEffect(() => {
    if (active && autoFocus) return focusSoon(inputRef)
  }, [active, autoFocus])

  const submit = () => {
    const cmd = draft.trim()
    setError('')
    if (ui.running) {
      if (terminalBridge.available()) {
        void terminalBridge.write(card.id, draft + '\n').catch(() => {})
      }
      setDraft('')
      return
    }
    if (!cmd) return
    setHistory((h) => (h[h.length - 1] === cmd ? h : [...h.slice(-49), cmd]))
    setHistIdx(-1)
    setDraft('')
    if (!terminalBridge.available()) {
      setTermState(card.id, (prev) => ({
        ...prev,
        output: prev.output + `$ ${cmd}\n(Terminal execution requires the desktop app.)\n`,
      }))
      return
    }
    void terminalBridge.run(card.id, cmd, ui.cwd || initialCwd).catch((e) => {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e))
    })
  }

  const spans = useMemo(() => parseAnsi(ui.output), [ui.output])
  const shortCwd = (ui.cwd || initialCwd).split(/[\\/]/).filter(Boolean).pop() || '~'

  return (
    <div
      className="terminal-card"
      aria-label={card.title}
      onClick={() => {
        if (active && !window.getSelection()?.toString()) inputRef.current?.focus({ preventScroll: true })
      }}
    >
      <pre ref={outRef} className={`terminal-output nodrag${active ? ' nowheel' : ''}`}>
        {!ui.output && (
          <span className="terminal-empty">
            {shortCwd} — run a command below (e.g. npm run dev)
          </span>
        )}
        {spans.map((sp, i) => (
          <span
            key={i}
            style={{
              ...(sp.color ? { color: sp.color } : {}),
              ...(sp.bold ? { fontWeight: 600 } : {}),
              ...(sp.dim ? { opacity: 0.68 } : {}),
            }}
          >
            {sp.text.split(URL_RE).map((part, j) =>
              j % 2 === 1 && actions.openBrowserUrl ? (
                <button
                  key={j}
                  type="button"
                  className="terminal-url-link"
                  title={`Open ${part} in a Browser card`}
                  onClick={(e) => {
                    e.stopPropagation()
                    actions.openBrowserUrl?.(part, card.id)
                  }}
                >
                  {part}
                </button>
              ) : (
                part
              ),
            )}
          </span>
        ))}
      </pre>

      {error && <div className="terminal-error">{error}</div>}

      <form
        className="terminal-input-row nodrag"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <span className="terminal-prompt" title={ui.cwd || initialCwd}>
          {ui.running ? <span className="terminal-live-dot" /> : <span className="terminal-cwd">{shortCwd}</span>}
          <span className="terminal-dollar">{ui.running ? '>' : '$'}</span>
        </span>
        <input
          ref={inputRef}
          type="text"
          className="terminal-input nokey"
          aria-label="Terminal command"
          spellCheck={false}
          autoComplete="off"
          placeholder={ui.running ? 'Send stdin… (Ctrl+C to stop)' : 'Run command…'}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.ctrlKey && e.key.toLowerCase() === 'c' && ui.running) {
              e.preventDefault()
              void terminalBridge.interrupt(card.id).catch(() => {})
              return
            }
            if (e.key === 'ArrowUp' && !ui.running && history.length) {
              e.preventDefault()
              const next = histIdx < 0 ? history.length - 1 : Math.max(0, histIdx - 1)
              setHistIdx(next)
              setDraft(history[next] ?? '')
            } else if (e.key === 'ArrowDown' && !ui.running && histIdx >= 0) {
              e.preventDefault()
              const next = histIdx + 1
              if (next >= history.length) {
                setHistIdx(-1)
                setDraft('')
              } else {
                setHistIdx(next)
                setDraft(history[next] ?? '')
              }
            }
          }}
        />
        <button type="submit" className="iconbtn terminal-run-btn" aria-label="Run command" title="Run (Enter)">
          <CornerDownLeft size={13} />
        </button>
      </form>
    </div>
  )
}

registerCardUI({
  kind: 'terminal',
  addMenu: { label: 'Terminal', hint: 'Shell in the project folder', order: 20, keywords: 'shell command' },
  iconClass: 'terminal',
  icon: (size = 13) => <Terminal size={size} className="item-icon terminal" />,
  HeaderActions: TerminalHeaderActions,
  Body: TerminalCardBody,
})
