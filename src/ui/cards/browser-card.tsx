// Built-in Live Browser card: Electron <webview> for localhost dev servers and any web URL.
// Uses a single compact header bar (back/forward/reload, compact URL pill, Desktop/Mobile, DevTools)
// with zero second address bar. Shares a persistent partition (persist:codeboard-browser) and
// registers its webContentsId with electron/browser.cjs for screenshot + console + MCP control.
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { AlertTriangle, ArrowLeft, ArrowRight, Bot, ExternalLink, Globe, Hand, Loader2, Monitor, RotateCw, ShieldCheck, Smartphone, SquareTerminal, X } from 'lucide-react'
import { browserPropsOf, browserTitleFromUrl, isLocalhostUrl, normalizeBrowserUrl } from '../../core/cards'
import { browserBridge, openExternalUrl } from '../bridge'
import type { BrowserDiagnostics } from '../bridge'
import { useWebviewSelection } from '../card-selection'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps, CardHeaderProps } from '../card-registry'

// React drops an unrecognized boolean attribute. Electron reads allowpopups when the guest attaches.
const WEBVIEW_ATTRIBUTES: Record<string, string> = { partition: 'persist:codeboard-browser', allowpopups: 'true' }

type ElectronWebviewElement = HTMLWebViewElement & {
  src: string
  partition: string
  getWebContentsId(): number
  canGoBack(): boolean
  canGoForward(): boolean
  goBack(): void
  goForward(): void
  reload(): void
  stop(): void
  loadURL(url: string): Promise<void>
}

// ─── Shared reactive state between HeaderLeft, HeaderActions, and Body ───────

type BrowserUiState = {
  url: string
  loading: boolean
  canBack: boolean
  canForward: boolean
  errorCount: number
  diagOpen: boolean
}

type BrowserControlFns = {
  goBack(): void
  goForward(): void
  reloadOrStop(): void
  navigate(raw: string): void
  toggleDiag(): void
}

const DEFAULT_UI: BrowserUiState = {
  url: '',
  loading: false,
  canBack: false,
  canForward: false,
  errorCount: 0,
  diagOpen: false,
}

const uiStates = new Map<string, BrowserUiState>()
const controllers = new Map<string, BrowserControlFns>()
const listeners = new Map<string, Set<() => void>>()

function emitBrowserUi(id: string) {
  const set = listeners.get(id)
  if (!set) return
  for (const fn of set) fn()
}

function setBrowserUi(id: string, patch: Partial<BrowserUiState>) {
  const prev = uiStates.get(id) ?? DEFAULT_UI
  const next = { ...prev, ...patch }
  const changed = (Object.keys(next) as (keyof BrowserUiState)[]).some((k) => prev[k] !== next[k])
  if (!changed) return
  uiStates.set(id, next)
  emitBrowserUi(id)
}

function useBrowserUi(id: string, fallbackUrl: string): BrowserUiState {
  const subscribe = useCallback(
    (cb: () => void) => {
      let set = listeners.get(id)
      if (!set) {
        set = new Set()
        listeners.set(id, set)
      }
      set.add(cb)
      return () => {
        set!.delete(cb)
        if (!set!.size) listeners.delete(id)
      }
    },
    [id],
  )
  const snap = useSyncExternalStore(subscribe, () => uiStates.get(id) ?? DEFAULT_UI)
  return snap.url ? snap : { ...snap, url: fallbackUrl }
}

function compactUrlLabel(url: string): string {
  return url.replace(/^https?:\/\//i, '').replace(/\/$/, '') || url
}

// ─── Single Header Bar: Left (Nav + Compact URL) & Right (Actions + DevTools) ─

function BrowserHeaderLeft({ card }: CardHeaderProps) {
  const props = browserPropsOf(card)
  const ui = useBrowserUi(card.id, props.url)
  const [focused, setFocused] = useState(false)
  const [draft, setDraft] = useState(props.url)
  const inputRef = useRef<HTMLInputElement>(null)
  const useWebview = browserBridge.available()

  useEffect(() => {
    if (!focused) setDraft(ui.url)
  }, [ui.url, focused])

  return (
    <span className="browser-head-left" onDoubleClick={(e) => e.stopPropagation()}>
      <span className="browser-head-nav nodrag">
        <button
          type="button"
          className="iconbtn"
          aria-label="Back"
          title="Back"
          disabled={!useWebview || !ui.canBack}
          onClick={() => controllers.get(card.id)?.goBack()}
        >
          <ArrowLeft size={12} />
        </button>
        <button
          type="button"
          className="iconbtn"
          aria-label="Forward"
          title="Forward"
          disabled={!useWebview || !ui.canForward}
          onClick={() => controllers.get(card.id)?.goForward()}
        >
          <ArrowRight size={12} />
        </button>
        <button
          type="button"
          className="iconbtn"
          aria-label={ui.loading ? 'Stop loading' : 'Reload'}
          title={ui.loading ? 'Stop' : 'Reload'}
          onClick={() => controllers.get(card.id)?.reloadOrStop()}
        >
          {ui.loading ? <Loader2 size={12} className="spin" /> : <RotateCw size={12} />}
        </button>
      </span>

      <form
        className={`browser-head-url-wrap nodrag${focused ? ' focused' : ''}`}
        onSubmit={(e) => {
          e.preventDefault()
          controllers.get(card.id)?.navigate(draft)
          inputRef.current?.blur()
        }}
      >
        <Globe size={12} className="item-icon browser" />
        <input
          ref={inputRef}
          type="text"
          className="browser-head-url nokey"
          aria-label="Browser URL"
          placeholder="localhost:3000"
          spellCheck={false}
          value={focused ? draft : compactUrlLabel(ui.url)}
          onFocus={(e) => {
            setDraft(ui.url)
            setFocused(true)
            requestAnimationFrame(() => e.target.select())
          }}
          onBlur={() => setFocused(false)}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Escape') {
              setDraft(ui.url)
              inputRef.current?.blur()
            }
          }}
        />
      </form>
    </span>
  )
}

function BrowserHeaderActions({ board, card, actions }: CardHeaderProps) {
  const props = browserPropsOf(card)
  const ui = useBrowserUi(card.id, props.url)
  const isMobile = props.viewportPreset === 'mobile'
  const isLocal = isLocalhostUrl(props.url)
  const agentAllowed = isLocal || Boolean(props.allowAgentControl)
  const useWebview = browserBridge.available()
  const devToolsOpen = board.cards.some((c) => c.parentId === card.id && c.kind === 'devtools' && !c.archived && card.activeChildId === c.id)

  return (
    <>
      {ui.errorCount > 0 && (
        <button
          type="button"
          className={`rf-pill-btn browser-err-pill${ui.diagOpen ? ' on' : ''}`}
          aria-label={`Browser errors (${ui.errorCount})`}
          title="Show console and network errors"
          onClick={() => controllers.get(card.id)?.toggleDiag()}
        >
          <AlertTriangle size={11} />
          <span>{ui.errorCount}</span>
        </button>
      )}
      {!isLocal && (
        <button
          type="button"
          className={`rf-pill-btn${agentAllowed ? ' on' : ''}`}
          aria-pressed={agentAllowed}
          aria-label={agentAllowed ? 'Disable agent browser control' : 'Allow agent browser control'}
          title={agentAllowed ? 'Agent can inspect & click this external site' : 'Allow agent to inspect & drive this external site'}
          onClick={() => {
            const next = !props.allowAgentControl
            actions.updateCardProps(card.id, { allowAgentControl: next })
            if (useWebview) void browserBridge.setAgentControl(card.id, next).catch(() => {})
          }}
        >
          <ShieldCheck size={11} />
          <span>{agentAllowed ? 'Agent on' : 'Allow agent'}</span>
        </button>
      )}
      <button
        type="button"
        className="rf-pill-btn"
        aria-label={isMobile ? 'Switch to desktop width' : 'Switch to mobile width'}
        title={isMobile ? 'Desktop width (960px)' : 'Mobile width (410px)'}
        onClick={() =>
          actions.updateCardProps(
            card.id,
            { viewportPreset: isMobile ? 'desktop' : 'mobile' },
            { resetWidth: true },
          )
        }
      >
        {isMobile ? <Smartphone size={11} /> : <Monitor size={11} />}
        <span>{isMobile ? 'Mobile' : 'Desktop'}</span>
      </button>
      <button
        type="button"
        className="iconbtn"
        aria-label="Open in default browser"
        title="Open in default browser for sites that require it. Sign-in stays there."
        disabled={!/^https?:\/\//i.test(ui.url)}
        onClick={() => void openExternalUrl(ui.url)}
      >
        <ExternalLink size={13} />
      </button>
      <button
        type="button"
        className={`iconbtn${devToolsOpen ? ' on' : ''}`}
        aria-pressed={devToolsOpen}
        aria-label="Inspect & Console"
        title="Open DevTools in attached side panel"
        disabled={!useWebview}
        onClick={() => actions.toggleBrowserDevTools(card.id)}
      >
        <SquareTerminal size={13} />
      </button>
    </>
  )
}

// ─── Browser Body (no second address bar) ────────────────────────────────────

function BrowserCardBody({ board, card, active, isCanvasDragging, actions }: CardBodyProps) {
  const artifact = card
  const props = browserPropsOf(artifact)
  const webviewRef = useRef<ElectronWebviewElement | null>(null)
  useWebviewSelection(webviewRef)
  const initialUrlRef = useRef(props.url)
  const lastNavUrlRef = useRef(props.url)
  const registeredRef = useRef(false)
  const mountedRef = useRef(true)
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const artifactRef = useRef(artifact)
  artifactRef.current = artifact

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const [loadError, setLoadError] = useState('')
  const [diag, setDiag] = useState<BrowserDiagnostics>({ consoleErrors: [], networkErrors: [] })
  const [diagOpen, setDiagOpen] = useState(false)
  const [agentActivity, setAgentActivity] = useState<{ active: boolean; label: string }>({ active: false, label: '' })
  const [agentPaused, setAgentPaused] = useState(false)

  const useWebview = browserBridge.available()
  const interactive = active && !isCanvasDragging

  const refreshDiagnostics = useCallback(() => {
    if (!browserBridge.available()) return
    void browserBridge
      .getDiagnostics(artifact.id)
      .then((d) => {
        if (!mountedRef.current) return
        setDiag(d)
        setBrowserUi(artifact.id, { errorCount: d.consoleErrors.length + d.networkErrors.length })
      })
      .catch(() => {})
  }, [artifact.id])

  const navigateTo = useCallback(
    (raw: string) => {
      const next = normalizeBrowserUrl(raw)
      lastNavUrlRef.current = next
      setBrowserUi(artifact.id, { url: next })
      setLoadError('')
      actionsRef.current.updateCardProps(artifact.id, { url: next })
      const wv = webviewRef.current
      if (useWebview && wv) {
        try {
          void wv.loadURL(next).catch(() => {})
        } catch {
          wv.src = next
        }
      }
    },
    [artifact.id, useWebview],
  )

  useEffect(() => {
    setBrowserUi(artifact.id, { diagOpen })
  }, [artifact.id, diagOpen])

  useEffect(() => {
    setBrowserUi(artifact.id, { url: lastNavUrlRef.current })
    controllers.set(artifact.id, {
      goBack: () => {
        try {
          webviewRef.current?.goBack()
        } catch {
          /* webview not ready yet */
        }
      },
      goForward: () => {
        try {
          webviewRef.current?.goForward()
        } catch {
          /* webview not ready yet */
        }
      },
      reloadOrStop: () => {
        if (!useWebview) return
        const cur = uiStates.get(artifact.id)
        try {
          if (cur?.loading) webviewRef.current?.stop()
          else webviewRef.current?.reload()
        } catch {
          /* webview not ready yet */
        }
      },
      navigate: navigateTo,
      toggleDiag: () => setDiagOpen((o) => !o),
    })
    return () => {
      controllers.delete(artifact.id)
      uiStates.delete(artifact.id)
    }
  }, [artifact.id, navigateTo, useWebview])

  useEffect(() => {
    if (!useWebview) return
    return browserBridge.onEvent((ev) => {
      if (ev.type === 'activity' && ev.artifactId === artifact.id) {
        setAgentActivity({ active: ev.active, label: ev.label })
      }
    })
  }, [artifact.id, useWebview])

  useEffect(() => {
    if (!useWebview || !registeredRef.current) return
    void browserBridge.setAgentControl(artifact.id, Boolean(props.allowAgentControl)).catch(() => {})
  }, [artifact.id, props.allowAgentControl, useWebview])

  // Sync external URL changes (e.g. if an agent updates artifact.props.url).
  useEffect(() => {
    if (props.url === lastNavUrlRef.current) return
    lastNavUrlRef.current = props.url
    setBrowserUi(artifact.id, { url: props.url })
    const wv = webviewRef.current
    if (useWebview && wv && registeredRef.current) {
      void wv.loadURL(props.url).catch(() => {})
    }
  }, [artifact.id, props.url, useWebview])

  useEffect(() => {
    if (!useWebview) return
    const wv = webviewRef.current
    if (!wv) return

    const syncNav = (nextUrl?: string) => {
      try {
        setBrowserUi(artifact.id, { canBack: wv.canGoBack(), canForward: wv.canGoForward() })
      } catch {
        /* webview not ready yet */
      }
      if (nextUrl && nextUrl !== 'about:blank') {
        lastNavUrlRef.current = nextUrl
        setBrowserUi(artifact.id, { url: nextUrl })
        const cur = artifactRef.current
        const curUrl = browserPropsOf(cur).url
        if (nextUrl !== curUrl) {
          actionsRef.current.updateCardProps(cur.id, { url: nextUrl })
        }
      }
    }

    const onDomReady = () => {
      try {
        const wcId = wv.getWebContentsId()
        registeredRef.current = true
        const allow = Boolean(browserPropsOf(artifactRef.current).allowAgentControl)
        void browserBridge.register(board.projectId, artifact.id, wcId, allow).then(() => refreshDiagnostics()).catch(() => {})
      } catch {
        /* ignore */
      }
      syncNav()
    }

    const onStartLoading = () => {
      setBrowserUi(artifact.id, { loading: true })
      setLoadError('')
    }

    const onStopLoading = () => {
      setBrowserUi(artifact.id, { loading: false })
      syncNav()
      refreshDiagnostics()
    }

    const onNavigate = (e: Event) => {
      const url = (e as Event & { url?: string }).url
      setLoadError('')
      syncNav(url)
    }

    const onFailLoad = (e: Event) => {
      const ev = e as Event & { errorCode?: number; errorDescription?: string; isMainFrame?: boolean; validatedURL?: string }
      if (ev.errorCode === -3) return
      if (ev.isMainFrame !== false) {
        setBrowserUi(artifact.id, { loading: false })
        setLoadError(`${ev.errorDescription || 'Failed to load'} (${ev.validatedURL || lastNavUrlRef.current})`)
      }
      refreshDiagnostics()
    }

    const onTitleUpdated = (e: Event) => {
      const title = (e as Event & { title?: string }).title?.trim()
      if (!title) return
      const cur = artifactRef.current
      const curUrl = browserPropsOf(cur).url
      const autoTitle = browserTitleFromUrl(curUrl)
      if (!cur.title || cur.title === 'Browser' || cur.title === autoTitle || cur.title.startsWith('localhost')) {
        actionsRef.current.renameCard(cur.id, title.slice(0, 60))
      }
    }

    const onConsoleMessage = (e: Event) => {
      const level = (e as Event & { level?: number | string }).level
      if (level === 2 || level === 3 || level === 'warning' || level === 'error' || level === undefined) refreshDiagnostics()
    }

    wv.addEventListener('dom-ready', onDomReady)
    wv.addEventListener('did-start-loading', onStartLoading)
    wv.addEventListener('did-stop-loading', onStopLoading)
    wv.addEventListener('did-navigate', onNavigate)
    wv.addEventListener('did-navigate-in-page', onNavigate)
    wv.addEventListener('did-fail-load', onFailLoad)
    wv.addEventListener('page-title-updated', onTitleUpdated)
    wv.addEventListener('console-message', onConsoleMessage)

    return () => {
      wv.removeEventListener('dom-ready', onDomReady)
      wv.removeEventListener('did-start-loading', onStartLoading)
      wv.removeEventListener('did-stop-loading', onStopLoading)
      wv.removeEventListener('did-navigate', onNavigate)
      wv.removeEventListener('did-navigate-in-page', onNavigate)
      wv.removeEventListener('did-fail-load', onFailLoad)
      wv.removeEventListener('page-title-updated', onTitleUpdated)
      wv.removeEventListener('console-message', onConsoleMessage)
      registeredRef.current = false
      void browserBridge.unregister(artifact.id).catch(() => {})
    }
  }, [board.projectId, artifact.id, useWebview, refreshDiagnostics])

  const errorCount = diag.consoleErrors.length + diag.networkErrors.length

  return (
    <div className={`browser-card${agentActivity.active ? ' agent-driving' : ''}`} aria-label={artifact.title}>
      {(agentActivity.active || agentPaused) && (
        <div className={`browser-agent-banner nodrag${agentPaused ? ' paused' : ''}`} role="status">
          <span className="browser-agent-label">
            {agentPaused ? <Hand size={12} /> : <Bot size={12} />}
            <span>{agentPaused ? 'You have control (agent paused)' : agentActivity.label || 'Agent driving browser…'}</span>
          </span>
          <button
            type="button"
            className="rf-pill-btn"
            onClick={() => {
              const next = !agentPaused
              setAgentPaused(next)
              void browserBridge.setPaused(artifact.id, next).catch(() => {})
            }}
          >
            {agentPaused ? 'Resume agent' : 'Take over'}
          </button>
        </div>
      )}

      {diagOpen && errorCount > 0 && (
        <div className="browser-diag nodrag nowheel" role="region" aria-label="Browser errors">
          <div className="browser-diag-head">
            <span>Errors ({errorCount})</span>
            <span className="browser-diag-actions">
              <button
                type="button"
                className="linkbtn"
                onClick={() => {
                  void browserBridge.clearDiagnostics(artifact.id).catch(() => {})
                  setDiag({ consoleErrors: [], networkErrors: [] })
                  setBrowserUi(artifact.id, { errorCount: 0, diagOpen: false })
                  setDiagOpen(false)
                }}
              >
                Clear
              </button>
              <button type="button" className="iconbtn" aria-label="Close errors" onClick={() => setDiagOpen(false)}>
                <X size={12} />
              </button>
            </span>
          </div>
          <ul>
            {diag.networkErrors.map((err, i) => (
              <li key={`net-${i}`} className="net">{err}</li>
            ))}
            {diag.consoleErrors.map((err, i) => (
              <li key={`con-${i}`}>{err}</li>
            ))}
          </ul>
        </div>
      )}

      <div className={`rf-browser-viewport${interactive ? '' : ' passive'}`}>
        {loadError && (
          <div className="browser-load-error nodrag">
            <p>{loadError}</p>
            <button type="button" className="action secondary" onClick={() => navigateTo(lastNavUrlRef.current)}>
              <RotateCw size={12} /> Retry
            </button>
          </div>
        )}
        {useWebview ? (
          <webview
            ref={(el) => {
              webviewRef.current = el as ElectronWebviewElement | null
            }}
            className={`browser-webview${interactive ? '' : ' passive'}`}
            {...WEBVIEW_ATTRIBUTES}
            src={initialUrlRef.current}
          />
        ) : (
          <iframe
            className={`browser-webview${interactive ? '' : ' passive'}`}
            title={artifact.title}
            src={props.url}
            sandbox="allow-scripts allow-forms allow-same-origin"
          />
        )}
      </div>
    </div>
  )
}

registerCardUI({
  kind: 'browser',
  addMenu: { label: 'Browser', hint: 'Live web page or localhost', order: 10, keywords: 'web url localhost' },
  iconClass: 'browser',
  icon: (size = 13) => <Globe size={size} className="item-icon browser" />,
  HeaderLeft: BrowserHeaderLeft,
  HeaderActions: BrowserHeaderActions,
  Body: BrowserCardBody,
})
