// Live browser card backend for Electron <webview> instances.
// Manages persistent isolated browser sessions, early diagnostics (console & load errors),
// screenshot + interactive DOM context capture for AI threads, live agent activity events,
// and safe action execution driven by the local MCP server (electron/browser-mcp.cjs).
const { app, BrowserWindow, ipcMain, session, webContents } = require('electron')
const crypto = require('node:crypto')
const path = require('node:path')
const { boardDirOf } = require('./board.cjs')
const { writeAtomic } = require('./card-files.cjs')

const BROWSER_PARTITION = 'persist:codeboard-browser'
const SAFE_ID = /^[\w-]{1,80}$/
const MAX_CONSOLE_LOGS = 30
const MAX_NETWORK_ERRORS = 20

function isAllowedBrowserUrl(raw) {
  if (!raw || raw === 'about:blank') return true
  try {
    const u = new URL(String(raw))
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

function isLocalhostUrl(raw) {
  if (!raw) return false
  try {
    const u = new URL(String(raw))
    return (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1' || u.hostname === '[::1]')
    )
  } catch {
    return false
  }
}

function cleanUserAgent(ua) {
  return String(ua || '')
    .replace(/\s*Electron\/[\d.]+/gi, '')
    .replace(/\s*Codeboard\/[\d.]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/** In-memory registry of mounted live browser cards: artifactId -> entry. */
const registry = new Map()
/** WebContents IDs of embedded DevTools <webview> panels (allowed to load devtools://). */
const devtoolsWcIds = new Set()
/** Early diagnostic buffers keyed by webContentsId (captures errors logged before dom-ready). */
const wcBuffers = new Map()
/** Cards where the user clicked "Take over" to pause agent control. */
const pausedCards = new Set()
/** Pending browser_open requests waiting for the renderer to mount a new card. */
const pendingOpens = new Map()
/** Pending idle-clear timers for live agent activity badges, keyed by artifactId. */
const activityTimers = new Map()
let securityInstalled = false

function broadcast(payload) {
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && win.webContents.session === session.defaultSession) win.webContents.send('browser:event', payload)
    }
  } catch {
    /* ignore in unit tests */
  }
}

function setActivity(artifactId, active, label = '') {
  const id = String(artifactId)
  const prev = activityTimers.get(id)
  if (prev) {
    clearTimeout(prev)
    activityTimers.delete(id)
  }
  broadcast({ type: 'activity', artifactId: id, active: Boolean(active), label: String(label || '') })
}

function scheduleActivityClear(artifactId) {
  const id = String(artifactId)
  const prev = activityTimers.get(id)
  if (prev) clearTimeout(prev)
  const timer = setTimeout(() => {
    activityTimers.delete(id)
    broadcast({ type: 'activity', artifactId: id, active: false, label: '' })
  }, 900)
  timer.unref?.()
  activityTimers.set(id, timer)
}

function getOrCreateBuffer(wc) {
  const wcId = wc.id
  let buf = wcBuffers.get(wcId)
  if (buf) return buf
  buf = { consoleErrors: [], networkErrors: [] }
  wcBuffers.set(wcId, buf)

  const onConsole = (detailsOrEvent, legacyLevel, legacyMessage, legacyLine, legacySource) => {
    const isObj = detailsOrEvent && typeof detailsOrEvent === 'object' && 'message' in detailsOrEvent
    const rawLevel = isObj ? detailsOrEvent.level : legacyLevel
    const msg = String(isObj ? detailsOrEvent.message : legacyMessage || '').trim()
    const line = isObj ? detailsOrEvent.lineNumber : legacyLine
    const source = String(isObj ? detailsOrEvent.sourceId : legacySource || '')
    const isErr = rawLevel === 'error' || rawLevel === 3
    const isWarn = rawLevel === 'warning' || rawLevel === 2
    if (!msg || (!isErr && !isWarn)) return
    if (msg.startsWith('Electron Security Warning')) return
    const loc = source ? ` (${source.split('/').pop()}${line ? `:${line}` : ''})` : ''
    const formatted = `[${isErr ? 'error' : 'warn'}] ${msg.slice(0, 400)}${loc}`
    buf.consoleErrors.push(formatted)
    if (buf.consoleErrors.length > MAX_CONSOLE_LOGS) {
      buf.consoleErrors.splice(0, buf.consoleErrors.length - MAX_CONSOLE_LOGS)
    }
  }

  const onFailLoad = (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (errorCode === -3) return
    const label = `${isMainFrame ? 'page' : 'frame'} failed (${errorCode} ${errorDescription || ''}): ${validatedURL || ''}`.trim()
    buf.networkErrors.push(label.slice(0, 400))
    if (buf.networkErrors.length > MAX_NETWORK_ERRORS) {
      buf.networkErrors.splice(0, buf.networkErrors.length - MAX_NETWORK_ERRORS)
    }
  }

  const onDidStartNav = (_e, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      buf.consoleErrors.length = 0
      buf.networkErrors.length = 0
    }
  }

  wc.on('console-message', onConsole)
  wc.on('did-fail-load', onFailLoad)
  wc.on('did-start-navigation', onDidStartNav)
  wc.on('devtools-opened', () => {
    for (const [aid, entry] of registry.entries()) {
      if (entry.webContentsId === wcId) broadcast({ type: 'devtools', artifactId: aid, open: true })
    }
  })
  wc.on('devtools-closed', () => {
    for (const [aid, entry] of registry.entries()) {
      if (entry.webContentsId === wcId) broadcast({ type: 'devtools', artifactId: aid, open: false })
    }
  })
  wc.once('destroyed', () => {
    wcBuffers.delete(wcId)
    for (const [aid, entry] of registry.entries()) {
      if (entry.webContentsId === wcId) {
        registry.delete(aid)
        pausedCards.delete(aid)
        clearTimeout(activityTimers.get(aid))
        activityTimers.delete(aid)
      }
    }
  })
  return buf
}

function getLiveWebContents(artifactId) {
  const entry = registry.get(String(artifactId || ''))
  if (!entry) return null
  const wc = webContents.fromId(entry.webContentsId)
  if (!wc || wc.isDestroyed()) {
    registry.delete(entry.artifactId)
    return null
  }
  const buf = getOrCreateBuffer(wc)
  return { entry, wc, buf }
}

function checkAgentPermission(live, targetUrl) {
  if (pausedCards.has(live.entry.artifactId)) {
    throw new Error('User paused agent control on this browser card ("Take over" is active).')
  }
  const curUrl = targetUrl || live.wc.getURL()
  if (isLocalhostUrl(curUrl) || live.entry.allowAgentControl) return true
  throw new Error(
    `Agent control on external URL (${curUrl}) requires approval. Ask the user to enable "Allow agent" in the browser card header.`,
  )
}

function configureBrowserSession() {
  const ses = session.fromPartition(BROWSER_PARTITION)
  const ua = cleanUserAgent(ses.getUserAgent())
  if (ua) ses.setUserAgent(ua)
  return ses
}

/** Attach security rules for <webview> tags on a BrowserWindow. */
function attachBrowserWindowSecurity(mainWindow) {
  configureBrowserSession()

  mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    delete webPreferences.preload
    delete webPreferences.preloadURL
    webPreferences.nodeIntegration = false
    webPreferences.contextIsolation = true
    webPreferences.sandbox = true
    webPreferences.partition = BROWSER_PARTITION
    if (params.src && !isAllowedBrowserUrl(params.src)) {
      event.preventDefault()
    }
  })

  if (securityInstalled) return
  securityInstalled = true

  app.on('web-contents-created', (_event, wc) => {
    if (wc.getType() !== 'webview') return
    getOrCreateBuffer(wc)
    wc.on('will-navigate', (navEvent, url) => {
      if (devtoolsWcIds.has(wc.id) && String(url || '').startsWith('devtools://')) return
      if (!isAllowedBrowserUrl(url)) navEvent.preventDefault()
    })
    wc.once('destroyed', () => {
      devtoolsWcIds.delete(wc.id)
    })
    wc.on('did-create-window', (popup) => {
      popup.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      popup.webContents.on('will-navigate', (event, url) => {
        if (!isAllowedBrowserUrl(url)) event.preventDefault()
      })
      const close = () => { if (!popup.isDestroyed()) popup.destroy() }
      wc.once('destroyed', close)
      popup.once('closed', () => wc.removeListener('destroyed', close))
    })
    wc.setWindowOpenHandler(({ url }) => {
      if (!isAllowedBrowserUrl(url)) return { action: 'deny' }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 960,
          height: 720,
          autoHideMenuBar: true,
          webPreferences: {
            partition: BROWSER_PARTITION,
            webviewTag: false,
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
          },
        },
      }
    })
  })
}

async function extractPageDom(wc) {
  try {
    const res = await wc.executeJavaScript(
      `(() => {
        const text = ((document.body && document.body.innerText) || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 6000);
        const cssPath = (el) => {
          if (el.id) return '#' + CSS.escape(el.id);
          const testId = el.getAttribute('data-testid');
          if (testId) return '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';
          const name = el.getAttribute('name');
          if (name) return el.tagName.toLowerCase() + '[name="' + name.replace(/"/g, '\\\\"') + '"]';
          const parts = [];
          let cur = el;
          while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 4) {
            let seg = cur.tagName.toLowerCase();
            const parent = cur.parentElement;
            if (parent) {
              const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
              if (same.length > 1) seg += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
            }
            parts.unshift(seg);
            cur = parent;
          }
          return parts.join(' > ') || el.tagName.toLowerCase();
        };
        const els = [];
        const nodes = document.querySelectorAll('a[href], button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [contenteditable="true"]');
        for (const el of nodes) {
          if (els.length >= 60) break;
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          const label = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
          const item = {
            tag: el.tagName.toLowerCase(),
            selector: cssPath(el),
          };
          if (label) item.label = label;
          if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
            if (el.type && el.type !== 'password') item.type = el.type;
            if (el.type !== 'password' && 'value' in el && el.value) item.value = String(el.value).slice(0, 80);
          }
          if (el.disabled) item.disabled = true;
          els.push(item);
        }
        return { text, elements: els };
      })()`,
      true,
    )
    return {
      text: typeof res?.text === 'string' ? res.text : '',
      elements: Array.isArray(res?.elements) ? res.elements : [],
    }
  } catch {
    return { text: '', elements: [] }
  }
}

const ops = {
  register({ projectId, artifactId, webContentsId, allowAgentControl = false }) {
    const cleanId = String(artifactId || '')
    if (!SAFE_ID.test(cleanId)) throw new Error('Bad artifact id')
    const wcId = Number(webContentsId)
    const wc = Number.isInteger(wcId) ? webContents.fromId(wcId) : null
    if (!wc || wc.isDestroyed() || wc.getType() !== 'webview') {
      throw new Error('Browser webview is not available')
    }
    getOrCreateBuffer(wc)
    registry.set(cleanId, {
      projectId: String(projectId || ''),
      artifactId: cleanId,
      webContentsId: wcId,
      allowAgentControl: Boolean(allowAgentControl),
    })
    // Resolve any pending browser_open waiter for this artifactId.
    const waiter = pendingOpens.get(cleanId)
    if (waiter) {
      pendingOpens.delete(cleanId)
      waiter.resolve({ artifactId: cleanId, url: wc.getURL(), title: wc.getTitle() })
    }
    return { ok: true }
  },

  unregister({ artifactId }) {
    const cleanId = String(artifactId || '')
    registry.delete(cleanId)
    pausedCards.delete(cleanId)
    clearTimeout(activityTimers.get(cleanId))
    activityTimers.delete(cleanId)
    return { ok: true }
  },

  setAgentControl({ artifactId, allowAgentControl }) {
    const entry = registry.get(String(artifactId || ''))
    if (entry) entry.allowAgentControl = Boolean(allowAgentControl)
    return { ok: true }
  },

  setPaused({ artifactId, paused }) {
    const cleanId = String(artifactId || '')
    if (paused) {
      pausedCards.add(cleanId)
      setActivity(cleanId, false, '')
    } else {
      pausedCards.delete(cleanId)
    }
    return { ok: true, paused: pausedCards.has(cleanId) }
  },

  openCardReply({ requestId, artifactId, error }) {
    const key = String(requestId || '')
    const waiter = pendingOpens.get(key)
    if (!waiter) return { ok: false }
    pendingOpens.delete(key)
    clearTimeout(waiter.timer)
    if (error) {
      waiter.reject(new Error(String(error)))
      return { ok: true }
    }
    // If already registered, resolve immediately; otherwise wait briefly for dom-ready registration.
    const cleanId = String(artifactId || '')
    if (!SAFE_ID.test(cleanId)) {
      waiter.reject(new Error('Invalid browser artifact id'))
      return { ok: false }
    }
    const live = getLiveWebContents(cleanId)
    if (live) {
      waiter.resolve({ artifactId: cleanId, url: live.wc.getURL(), title: live.wc.getTitle() })
      return { ok: true }
    }
    const timer = setTimeout(() => {
      pendingOpens.delete(cleanId)
      waiter.resolve({ artifactId: cleanId, url: waiter.url, title: waiter.title || 'Browser' })
    }, 5000)
    pendingOpens.set(cleanId, {
      url: waiter.url,
      title: waiter.title,
      timer,
      resolve: (val) => {
        clearTimeout(timer)
        waiter.resolve(val)
      },
      reject: (err) => {
        clearTimeout(timer)
        waiter.reject(err)
      },
    })
    return { ok: true }
  },

  requestOpenCard({ projectId, threadId, placement, near, url, title, viewportPreset = 'desktop' }) {
    const cleanUrl = String(url || '').trim()
    if (!cleanUrl || !isAllowedBrowserUrl(cleanUrl)) throw new Error('Only http:// and https:// URLs are allowed')
    const requestId = 'open-' + crypto.randomUUID().slice(0, 8)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingOpens.delete(requestId)
        reject(new Error('Timed out waiting for Codeboard to open the browser card.'))
      }, 10_000)
      pendingOpens.set(requestId, {
        url: cleanUrl,
        title,
        timer,
        resolve: (val) => {
          clearTimeout(timer)
          resolve(val)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })
      broadcast({
        type: 'open-card',
        requestId,
        ...(projectId ? { projectId: String(projectId) } : {}),
        ...(threadId ? { threadId: String(threadId) } : {}),
        ...(placement === 'subcard' ? { placement: 'subcard' } : {}),
        ...(near ? { near: String(near) } : {}),
        url: cleanUrl,
        title: title ? String(title) : undefined,
        viewportPreset: viewportPreset === 'mobile' ? 'mobile' : 'desktop',
      })
    })
  },

  list() {
    const out = []
    for (const [id, entry] of registry.entries()) {
      const live = getLiveWebContents(id)
      if (!live) continue
      const url = live.wc.getURL()
      out.push({
        artifactId: id,
        projectId: entry.projectId,
        url,
        title: live.wc.getTitle(),
        consoleErrorCount: live.buf.consoleErrors.length,
        networkErrorCount: live.buf.networkErrors.length,
        agentControlAllowed: !pausedCards.has(id) && (isLocalhostUrl(url) || entry.allowAgentControl),
        paused: pausedCards.has(id),
      })
    }
    return out
  },

  getDiagnostics({ artifactId }) {
    const live = getLiveWebContents(artifactId)
    if (!live) return { consoleErrors: [], networkErrors: [] }
    return {
      consoleErrors: [...live.buf.consoleErrors],
      networkErrors: [...live.buf.networkErrors],
    }
  },

  clearDiagnostics({ artifactId }) {
    const live = getLiveWebContents(artifactId)
    if (live) {
      live.buf.consoleErrors.length = 0
      live.buf.networkErrors.length = 0
    }
    return { ok: true }
  },

  toggleDevTools({ artifactId }) {
    const live = getLiveWebContents(artifactId)
    if (!live) throw new Error('Browser card is not mounted')
    if (live.wc.isDevToolsOpened()) {
      live.wc.closeDevTools()
      return { open: false }
    }
    live.wc.openDevTools({ mode: 'detach' })
    return { open: true }
  },

  attachDevTools({ browserCardId, devtoolsWebContentsId }) {
    const live = getLiveWebContents(browserCardId)
    if (!live) throw new Error('Browser card is not mounted')
    const dtId = Number(devtoolsWebContentsId)
    const dtWc = Number.isInteger(dtId) ? webContents.fromId(dtId) : null
    if (!dtWc || dtWc.isDestroyed() || dtWc.getType() !== 'webview') throw new Error('DevTools panel is not ready')
    devtoolsWcIds.add(dtWc.id)
    try {
      if (live.wc.isDevToolsOpened()) live.wc.closeDevTools()
      live.wc.setDevToolsWebContents(dtWc)
      live.wc.openDevTools()
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : String(e))
    }
    return { ok: true }
  },

  closeDevTools({ browserCardId }) {
    const live = getLiveWebContents(browserCardId)
    if (live && live.wc.isDevToolsOpened()) {
      live.wc.closeDevTools()
    }
    return { ok: true }
  },

  async captureThumbnail({ artifactId }) {
    const live = getLiveWebContents(artifactId)
    if (!live) return null
    try {
      const img = await live.wc.capturePage()
      if (img.isEmpty()) return null
      const size = img.getSize()
      const scaled = size.width > 960 ? img.resize({ width: 960 }) : img
      return scaled.toDataURL()
    } catch {
      return null
    }
  },

  async captureContext({ projectId, artifactId, includeScreenshot = true, includeElements = false, fromAgent = false }) {
    const cleanId = String(artifactId || '')
    if (!SAFE_ID.test(cleanId)) throw new Error('Bad artifact id')
    const live = getLiveWebContents(cleanId)
    if (!live) return null
    if (fromAgent) checkAgentPermission(live)

    const { entry, wc, buf } = live
    const pid = projectId || entry.projectId
    if (fromAgent) setActivity(cleanId, true, 'Inspecting page…')
    try {
      const url = wc.getURL()
      const title = wc.getTitle()
      const dom = await extractPageDom(wc)

      let screenshotAbsPath
      let screenshotBase64
      if (includeScreenshot) {
        try {
          const img = await wc.capturePage()
          if (!img.isEmpty()) {
            const png = img.toPNG()
            // In .codeboard/cache, which Git ignores: a page can show private things (assets/ is committed).
            if (pid) {
              screenshotAbsPath = path.join(boardDirOf(pid), 'cache', `browser-${cleanId}.png`)
              writeAtomic(screenshotAbsPath, png)
            }
            if (fromAgent) screenshotBase64 = png.toString('base64')
          }
        } catch {
          /* ignore screenshot failure */
        }
      }

      return {
        artifactId: cleanId,
        url,
        title,
        text: dom.text,
        ...(includeElements ? { elements: dom.elements } : {}),
        consoleErrors: [...buf.consoleErrors],
        networkErrors: [...buf.networkErrors],
        ...(screenshotAbsPath ? { screenshotAbsPath } : {}),
        ...(screenshotBase64 ? { screenshotBase64 } : {}),
      }
    } finally {
      if (fromAgent) scheduleActivityClear(cleanId)
    }
  },

  async act({ artifactId, action, url, selector, text, key, deltaY = 0, fromAgent = false }) {
    const cleanId = String(artifactId || '')
    const live = getLiveWebContents(cleanId)
    if (!live) throw new Error('Browser card is not mounted')
    if (fromAgent) checkAgentPermission(live, action === 'navigate' ? url : undefined)

    const { wc } = live
    const actLabel =
      action === 'navigate'
        ? `Navigating to ${String(url || '').slice(0, 36)}…`
        : action === 'reload'
          ? 'Reloading page…'
          : action === 'click'
            ? `Clicking ${text ? `"${String(text).slice(0, 24)}"` : String(selector || 'element')}…`
            : action === 'type'
              ? `Typing into ${String(selector || 'input')}…`
              : action === 'press'
                ? `Pressing ${String(key || 'Enter')}…`
                : action === 'scroll'
                  ? 'Scrolling page…'
                  : `Running ${action}…`

    if (fromAgent) setActivity(cleanId, true, actLabel)
    try {
      if (action === 'navigate') {
        const targetUrl = String(url || '').trim()
        if (!targetUrl || !isAllowedBrowserUrl(targetUrl)) throw new Error('Only http:// and https:// URLs are allowed')
        await wc.loadURL(targetUrl)
        return { ok: true, url: wc.getURL(), title: wc.getTitle() }
      }
      if (action === 'reload') {
        wc.reload()
        return { ok: true, url: wc.getURL() }
      }
      if (action === 'click') {
        if (!selector && !text) throw new Error('Provide either selector or text to click')
        const clicked = await wc.executeJavaScript(
          `(() => {
            const sel = ${JSON.stringify(selector ? String(selector) : '')};
            const txt = ${JSON.stringify(text ? String(text).trim().toLowerCase() : '')};
            let el = sel ? document.querySelector(sel) : null;
            if (!el && txt) {
              const candidates = Array.from(document.querySelectorAll('button, a, [role="button"], [role="link"], input[type="submit"], input[type="button"], label'));
              el = candidates.find((c) => {
                const s = (c.innerText || c.getAttribute('aria-label') || c.value || '').trim().toLowerCase();
                return s === txt || s.includes(txt);
              }) || null;
            }
            if (!el) return null;
            el.scrollIntoView({ block: 'center', inline: 'center' });
            el.focus?.();
            el.click();
            return { tag: el.tagName.toLowerCase(), text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 80) };
          })()`,
          true,
        )
        if (!clicked) throw new Error(`Element not found: ${selector || text}`)
        return { ok: true, clicked, url: wc.getURL(), title: wc.getTitle() }
      }
      if (action === 'type') {
        if (!selector) throw new Error('selector is required for type')
        const typed = await wc.executeJavaScript(
          `(() => {
            const el = document.querySelector(${JSON.stringify(String(selector))});
            if (!el) return false;
            el.scrollIntoView({ block: 'center', inline: 'center' });
            el.focus();
            const val = ${JSON.stringify(String(text ?? ''))};
            if ('value' in el) {
              const proto = el.tagName === 'TEXTAREA'
                ? HTMLTextAreaElement.prototype
                : el.tagName === 'SELECT'
                  ? HTMLSelectElement.prototype
                  : el.tagName === 'INPUT'
                    ? HTMLInputElement.prototype
                    : null;
              const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
              if (setter) setter.call(el, val);
              else el.value = val;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            } else if (el.isContentEditable) {
              el.textContent = val;
              el.dispatchEvent(new Event('input', { bubbles: true }));
            }
            return true;
          })()`,
          true,
        )
        if (!typed) throw new Error(`Element not found: ${selector}`)
        return { ok: true }
      }
      if (action === 'press') {
        const k = String(key || 'Enter')
        wc.sendInputEvent({ type: 'keyDown', keyCode: k })
        wc.sendInputEvent({ type: 'keyUp', keyCode: k })
        return { ok: true, key: k }
      }
      if (action === 'scroll') {
        const dy = Number.isFinite(Number(deltaY)) ? Number(deltaY) : 0
        await wc.executeJavaScript(`window.scrollBy({ top: ${dy}, behavior: 'smooth' })`, true)
        return { ok: true }
      }
      throw new Error(`Unknown browser action: ${action}`)
    } finally {
      if (fromAgent) scheduleActivityClear(cleanId)
    }
  },
}

function serveBrowser() {
  ipcMain.handle('browser', async (_event, op, args) => {
    try {
      if (!Object.hasOwn(ops, op)) return { ok: false, error: 'Unknown browser operation ' + op }
      const payload = args && typeof args === 'object' ? args : {}
      return { ok: true, value: await ops[op](payload) }
    } catch (e) {
      return { ok: false, error: e?.message || String(e) }
    }
  })
}

module.exports = {
  BROWSER_PARTITION,
  isAllowedBrowserUrl,
  isLocalhostUrl,
  cleanUserAgent,
  attachBrowserWindowSecurity,
  serveBrowser,
  ops,
}
