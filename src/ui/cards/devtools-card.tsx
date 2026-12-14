// Built-in embedded Browser DevTools card (locked to its parent Browser card).
// Hosts real Chromium DevTools inside a dedicated <webview> via Electron's setDevToolsWebContents().
import React, { useEffect, useRef, useState } from 'react'
import { Bug } from 'lucide-react'
import { browserBridge } from '../bridge'
import { useWebviewSelection } from '../card-selection'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps } from '../card-registry'

type ElectronWebviewElement = HTMLWebViewElement & {
  getWebContentsId(): number
}

function DevToolsCardBody({ card, active, isCanvasDragging }: CardBodyProps) {
  const webviewRef = useRef<ElectronWebviewElement | null>(null)
  useWebviewSelection(webviewRef)
  const attachedRef = useRef(false)
  const [error, setError] = useState('')
  const useWebview = browserBridge.available()
  const interactive = active && !isCanvasDragging

  useEffect(() => {
    if (!useWebview || !card.parentId) return
    const wv = webviewRef.current
    if (!wv) return
    const browserId = card.parentId
    let cancelled = false
    let attaching = false

    const tryAttach = () => {
      if (cancelled || attachedRef.current || attaching) return
      let wcId: number
      try {
        wcId = wv.getWebContentsId()
      } catch {
        return
      }
      attaching = true
      setError('')
      void browserBridge
        .attachDevTools(browserId, wcId)
        .then(() => {
          attaching = false
          if (cancelled) {
            void browserBridge.closeDevTools(browserId).catch(() => {})
            return
          }
          attachedRef.current = true
          window.clearInterval(timer)
        })
        .catch((e) => {
          attaching = false
          if (cancelled) return
          setError(e instanceof Error ? e.message : String(e))
        })
    }

    wv.addEventListener('dom-ready', tryAttach)
    // Retry shortly in case the parent browser webview finishes registering right after us.
    const timer = window.setInterval(() => {
      if (attachedRef.current) window.clearInterval(timer)
      else if (!attaching) tryAttach()
    }, 350)

    return () => {
      cancelled = true
      window.clearInterval(timer)
      wv.removeEventListener('dom-ready', tryAttach)
      if (attachedRef.current) {
        attachedRef.current = false
        void browserBridge.closeDevTools(browserId).catch(() => {})
      }
    }
  }, [card.parentId, useWebview])

  return (
    <div className="devtools-card" aria-label={card.title}>
      {error && <div className="devtools-error">{error}</div>}
      {useWebview ? (
        <div className={`rf-devtools-viewport${interactive ? '' : ' passive'}`}>
          <webview
            ref={(el) => {
              webviewRef.current = el as ElectronWebviewElement | null
            }}
            className={`browser-webview${interactive ? '' : ' passive'}`}
            src="about:blank"
            partition="persist:codeboard-browser"
          />
        </div>
      ) : (
        <div className="devtools-empty">Embedded DevTools requires the Electron desktop app.</div>
      )}
    </div>
  )
}

registerCardUI({
  kind: 'devtools',
  iconClass: 'devtools',
  icon: (size = 13) => <Bug size={size} className="item-icon devtools" />,
  Body: DevToolsCardBody,
})
