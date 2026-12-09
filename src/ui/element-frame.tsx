// Sandboxed iframe runner for agent-authored HTML elements stored in .codeboard/elements/<id>/index.html.
// Bridges window.codeboard.{state, fs, exec, fetch, setContext, peek} over postMessage.
import React, { useEffect, useRef } from 'react'
import { isExecAllowedByManifest, parseElementManifest } from '../core/manifest'
import type { Card, CardStatusBadge } from '../core/model'
import { boardStore } from './bridge'

const FALLBACK_PREAMBLE = `<!doctype html><meta charset="utf-8"><style>
:root { color-scheme: dark; --background: #141517; --foreground: #eeeff1; --card: #1d1e22; --muted: #26272c;
  --muted-foreground: #96979e; --border: #38393f; --primary: #f2ab74; --primary-foreground: #26211d;
  --accent: #332a24; --accent-foreground: #f0c29f; --destructive: #e5736b; --success: #7fb685; --info: #7aa8dd;
  --radius: 8px; --font-sans: -apple-system, BlinkMacSystemFont, sans-serif; --font-mono: ui-monospace, Menlo, monospace; }
* { box-sizing: border-box; }
html { padding: 10px; background: transparent; color: var(--foreground); font: 13px/1.5 var(--font-sans); }
body { margin: 0; background: transparent; color: var(--foreground); }
button, input, select, textarea { font: inherit; color: inherit; }
</style><script>(() => {
  const post = (data) => parent.postMessage({ codeboard: true, ...data }, '*');
  let reqSeq = 0; const pending = new Map();
  addEventListener('message', (e) => {
    if (!e.data?.codeboardReply) return;
    const p = pending.get(e.data.id); if (!p) return; pending.delete(e.data.id);
    if (e.data.ok) p.resolve(e.data.value); else p.reject(new Error(e.data.error || 'Request failed'));
  });
  const rpc = (kind, payload) => new Promise((resolve, reject) => {
    const id = ++reqSeq; pending.set(id, { resolve, reject }); post({ rpc: { id, kind, payload } });
  });
  window.codeboard = {
    peek(targetId, label) { post({ peek: String(targetId || ''), label: label ? String(label) : '' }); },
    setContext(context) { post({ context }); },
    setStatus(status) { post({ status }); },
    askAgent(prompt) { post({ askAgent: typeof prompt === 'string' ? prompt : '' }); },
    fetch(url, opts = {}) { return rpc('fetch', { url: String(url || ''), method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body }); },
    state: { get() { return rpc('state:get', {}); }, set(value) { return rpc('state:set', { state: value }); } },
    fs: {
      list(relPath = '.') { return rpc('fs', { op: 'list', relPath }); },
      read(relPath) { return rpc('fs', { op: 'read', relPath }); },
      write(relPath, content) { return rpc('fs', { op: 'write', relPath, content }); },
      mkdir(relPath) { return rpc('fs', { op: 'mkdir', relPath }); },
      delete(relPath) { return rpc('fs', { op: 'delete', relPath }); },
    },
    exec(command, args) { return rpc('exec', { command: String(command || ''), ...(Array.isArray(args) ? { args } : {}) }); },
  };
})();</script>`

export type ElementFrameProps = {
  projectId: string
  artifact: Card
  interactive: boolean
  reloadToken?: number
  className?: string
  onContextUpdate?(context: string): void
  onStatusUpdate?(status: CardStatusBadge | null): void
  onAskAgent?(prompt: string): void
  onRequestExec(artifact: Card, command: string, args?: string[]): Promise<boolean>
  onOpenTarget?(targetId: string): void
}

export function ElementFrame({
  projectId,
  artifact,
  interactive,
  reloadToken = 0,
  className = '',
  onContextUpdate,
  onStatusUpdate,
  onAskAgent,
  onRequestExec,
  onOpenTarget,
}: ElementFrameProps) {
  const frameRef = useRef<HTMLIFrameElement>(null)
  const latestRef = useRef({ artifact, onContextUpdate, onStatusUpdate, onAskAgent, onRequestExec, onOpenTarget })
  latestRef.current = { artifact, onContextUpdate, onStatusUpdate, onAskAgent, onRequestExec, onOpenTarget }

  useEffect(() => {
    function onMsg(event: MessageEvent) {
      const win = frameRef.current?.contentWindow
      if (!win || event.source !== win || !event.data?.codeboard) return
      const cur = latestRef.current

      if (typeof event.data.peek === 'string' && event.data.peek.trim()) {
        cur.onOpenTarget?.(event.data.peek.trim())
      }

      if ('context' in event.data && event.data.context !== undefined) {
        const raw = event.data.context
        const text = typeof raw === 'string' ? raw : JSON.stringify(raw)
        cur.onContextUpdate?.(text.slice(0, 6000))
      }

      if ('status' in event.data) {
        const s = event.data.status
        if (s === null) {
          cur.onStatusUpdate?.(null)
        } else if (typeof s === 'string' && s.trim()) {
          cur.onStatusUpdate?.({ label: s.trim().slice(0, 40), tone: 'neutral' })
        } else if (s && typeof s === 'object' && typeof s.label === 'string' && s.label.trim()) {
          const rawTone = String(s.tone || 'neutral').toLowerCase()
          const tone: CardStatusBadge['tone'] =
            rawTone === 'ok' || rawTone === 'success'
              ? 'ok'
              : rawTone === 'warn' || rawTone === 'warning'
                ? 'warn'
                : rawTone === 'error' || rawTone === 'danger'
                  ? 'error'
                  : 'neutral'
          cur.onStatusUpdate?.({ label: s.label.trim().slice(0, 40), tone })
        }
      }

      if ('askAgent' in event.data && typeof event.data.askAgent === 'string') {
        cur.onAskAgent?.(event.data.askAgent)
      }

      const rpc = event.data.rpc
      if (rpc && typeof rpc.id === 'number' && typeof rpc.kind === 'string') {
        const reply = (data: Record<string, unknown>) => win.postMessage({ codeboardReply: true, id: rpc.id, ...data }, '*')
        void (async () => {
          try {
            const p = rpc.payload && typeof rpc.payload === 'object' ? rpc.payload : {}
            const manifest = parseElementManifest(cur.artifact.body || '')
            if (rpc.kind === 'fetch') {
              if (!boardStore.available()) {
                const res = await fetch(p.url, { method: p.method, headers: p.headers, body: p.method === 'GET' || p.method === 'HEAD' ? undefined : p.body })
                reply({ ok: true, value: { ok: res.ok, status: res.status, statusText: res.statusText, headers: {}, text: await res.text() } })
              } else {
                reply({
                  ok: true,
                  value: await boardStore.proxyFetch({
                    url: p.url,
                    method: p.method,
                    headers: p.headers,
                    body: p.body,
                    projectId,
                    allowedHosts: manifest.hosts.length ? manifest.hosts : undefined,
                  }),
                })
              }
              return
            }
            if (rpc.kind === 'state:get') {
              if (!boardStore.available()) {
                reply({ ok: true, value: null })
                return
              }
              reply({ ok: true, value: await boardStore.readElementState(projectId, cur.artifact.id) })
              return
            }
            if (rpc.kind === 'state:set') {
              if (boardStore.available()) {
                await boardStore.writeElementState(projectId, cur.artifact.id, p.state)
              }
              reply({ ok: true, value: { ok: true } })
              return
            }
            if (rpc.kind === 'fs') {
              if (!boardStore.available()) throw new Error('File access requires the desktop app')
              const value = await boardStore.elementFs({
                projectId,
                op: p.op,
                relPath: p.relPath,
                content: p.content,
              })
              reply({ ok: true, value })
              return
            }
            if (rpc.kind === 'exec') {
              if (!boardStore.available()) throw new Error('Script execution requires the desktop app')
              const cmd = String(p.command || '').trim()
              if (!cmd) throw new Error('Command is required')
              const args = Array.isArray(p.args) ? p.args.map(String) : []
              if (manifest.hasManifest && !isExecAllowedByManifest(manifest, cmd, args)) {
                reply({ ok: false, error: `Command "${cmd}" is not declared in this element's manifest.` })
                return
              }
              const approved = await cur.onRequestExec(cur.artifact, cmd, args.length ? args : undefined)
              if (!approved) {
                reply({ ok: false, error: 'Command execution was denied.' })
                return
              }
              const value = await boardStore.elementExec({ projectId, command: cmd, args: args.length ? args : undefined })
              reply({ ok: true, value })
              return
            }
            reply({ ok: false, error: `Unknown RPC: ${rpc.kind}` })
          } catch (e) {
            reply({ ok: false, error: e instanceof Error ? e.message : String(e) })
          }
        })()
      }
    }
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [projectId])

  const useAssetProtocol = boardStore.available()
  const src = useAssetProtocol
    ? `board-asset://${encodeURIComponent(projectId)}/elements/${encodeURIComponent(artifact.id)}/index.html?v=${artifact.updatedAt}-${reloadToken}`
    : undefined

  return (
    <iframe
      ref={frameRef}
      key={`${artifact.id}-${reloadToken}-${useAssetProtocol ? artifact.updatedAt : 'doc'}`}
      className={`el-iframe${interactive ? '' : ' passive'} ${className}`.trim()}
      title={artifact.title}
      sandbox="allow-scripts allow-forms allow-downloads"
      src={src}
      srcDoc={useAssetProtocol ? undefined : FALLBACK_PREAMBLE + (artifact.body || '')}
    />
  )
}
