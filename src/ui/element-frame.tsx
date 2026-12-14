// Sandboxed iframe runner for agent-authored HTML elements stored in .codeboard/elements/<id>/index.html.
// The window.codeboard SDK is defined once, in electron/assets.cjs, and injected when the board-asset protocol
// serves the element; this side answers its postMessage calls. Widgets are always allowed: exec, fs and fetch run
// without prompts.
import { useWidgetLayout } from './widget-cards'
import { useEffect, useRef } from 'react'
import type { Card, CardStatusBadge } from '../core/model'
import { useForkSelection } from './card-selection'
import { boardStore } from './bridge'

export type ElementFrameProps = {
  projectId: string
  artifact: Card
  interactive: boolean
  reloadToken?: number
  className?: string
  onContextUpdate?(context: string): void
  onStatusUpdate?(status: CardStatusBadge | null): void
  onAskAgent?(prompt: string): void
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
  onOpenTarget,
}: ElementFrameProps) {
  const onForkSelection = useForkSelection()
  const frameRef = useRef<HTMLIFrameElement>(null)
  const latestRef = useRef({ artifact, onContextUpdate, onStatusUpdate, onAskAgent, onForkSelection, onOpenTarget })
  latestRef.current = { artifact, onContextUpdate, onStatusUpdate, onAskAgent, onForkSelection, onOpenTarget }

  useEffect(() => {
    function onMsg(event: MessageEvent) {
      const win = frameRef.current?.contentWindow
      if (!win || event.source !== win || !event.data?.codeboard) return
      const cur = latestRef.current

      if (typeof event.data.forkSelection === 'string') {
        cur.onForkSelection?.(event.data.forkSelection)
        return
      }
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
            if (rpc.kind === 'fetch') {
              reply({ ok: true, value: await boardStore.proxyFetch({ url: p.url, method: p.method, headers: p.headers, body: p.body, projectId }) })
              return
            }
            if (rpc.kind === 'state:get') {
              reply({ ok: true, value: await boardStore.readElementState(projectId, cur.artifact.id) })
              return
            }
            if (rpc.kind === 'state:set') {
              await boardStore.writeElementState(projectId, cur.artifact.id, p.state)
              reply({ ok: true, value: { ok: true } })
              return
            }
            if (rpc.kind === 'fs') {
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
              const cmd = String(p.command || '').trim()
              if (!cmd) throw new Error('Command is required')
              const args = Array.isArray(p.args) ? p.args.map(String) : undefined
              reply({ ok: true, value: await boardStore.elementExec({ projectId, command: cmd, args }) })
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

  useWidgetLayout(frameRef, reloadToken)
  // Widgets run only in the desktop app, where the board-asset protocol injects the SDK and main answers exec/fs/fetch.
  if (!boardStore.available()) {
    return <div className={`el-iframe el-unavailable ${className}`.trim()}>HTML widgets run in the Codeboard desktop app.</div>
  }

  // Only a reload (the file changed, or Save & run) reruns the widget: moving, resizing or renaming the card bumps
  // its updatedAt and must not wipe what the widget is showing.
  return (
    <iframe
      ref={frameRef}
      key={`${artifact.id}-${reloadToken}`}
      className={`el-iframe${interactive ? '' : ' passive'} ${className}`.trim()}
      title={artifact.title}
      sandbox="allow-scripts allow-forms allow-downloads"
      src={`board-asset://${encodeURIComponent(projectId)}/elements/${encodeURIComponent(artifact.id)}/index.html?v=${reloadToken}`}
    />
  )
}
