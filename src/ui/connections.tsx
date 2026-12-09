import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronUp, Plus, RefreshCw, Search, Settings2, Star, Trash2 } from 'lucide-react'
import { PROVIDER_DEFAULTS, THINKING_OPTIONS } from '../core/connections'
import type { Connection, ProviderKind, ProviderModel, ProviderStatus, ThinkingLevel } from '../core/connections'

const PROVIDERS: ProviderKind[] = ['codex', 'claude']
const CUSTOM_MODEL = '__custom__'
const FAV_KEY = 'codeboard.favorite-models.v1'
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)

function loadFavorites(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(FAV_KEY) || '[]')
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function saveFavorites(list: string[]) {
  try {
    localStorage.setItem(FAV_KEY, JSON.stringify(list))
  } catch {
    /* storage unavailable */
  }
}

function favKey(connId: string, modelId: string): string {
  return `${connId}::${modelId}`
}

function shortModelLabel(label: string): string {
  return label.replace(/^(Claude|OpenAI)\s+/i, '').trim() || label
}

function effortShortLabel(provider: ProviderKind, effort?: ThinkingLevel): string {
  if (!effort) return ''
  const opt = THINKING_OPTIONS[provider].find((o) => o.id === effort)
  if (!opt) return ''
  return opt.id === 'xhigh' ? 'Extra' : opt.label
}

function connectionBadge(c: Connection, sameProviderCount: number): string {
  if (sameProviderCount <= 1) return ''
  const cleaned = c.name
    .replace(/^(Codex|Claude Code|Claude)\s*/i, '')
    .replace(/[()]/g, '')
    .trim()
  const source = cleaned || c.name
  const words = source.split(/[\s_-]+/).filter(Boolean)
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase()
  return source.slice(0, 2).toUpperCase()
}

export function ProviderIcon({ provider, size = 16 }: { provider: ProviderKind; size?: number }) {
  if (provider === 'claude') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="provider-svg claude">
        <path
          d="M12 2.4v6.1M12 15.5v6.1M2.4 12h6.1M15.5 12h6.1M5.2 5.2l4.3 4.3M14.5 14.5l4.3 4.3M18.8 5.2l-4.3 4.3M9.5 14.5l-4.3 4.3M8.3 3.1l2.3 5.6M13.4 15.3l2.3 5.6M3.1 8.3l5.6 2.3M15.3 13.4l5.6 2.3M15.7 3.1l-2.3 5.6M10.6 15.3l-2.3 5.6M20.9 8.3l-5.6 2.3M8.7 13.4l-5.6 2.3"
          stroke="#d97757"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
      </svg>
    )
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="provider-svg codex">
      <path
        d="M20.2 10.1a4.7 4.7 0 0 0-.4-3.9 4.8 4.8 0 0 0-5.2-2.3 4.7 4.7 0 0 0-3.6-1.6 4.8 4.8 0 0 0-4.6 3.3 4.7 4.7 0 0 0-3.2 2.3 4.8 4.8 0 0 0 .6 5.6 4.7 4.7 0 0 0 .4 3.9 4.8 4.8 0 0 0 5.2 2.3 4.7 4.7 0 0 0 3.6 1.6 4.8 4.8 0 0 0 4.6-3.3 4.7 4.7 0 0 0 3.2-2.3 4.8 4.8 0 0 0-.6-5.6Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M12 7.2v9.6M7.8 9.6l8.4 4.8M16.2 9.6l-8.4 4.8"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  )
}

function optionsForProvider(provider: ProviderKind, providers: ProviderStatus[]): ProviderModel[] {
  const status = providers.find((p) => p.id === provider)
  if (status?.modelOptions?.length) return status.modelOptions
  const ids = status?.models?.length ? status.models : PROVIDER_DEFAULTS[provider].models
  return ids.map((id) => ({ id, name: id }))
}

function defaultModelFor(provider: ProviderKind, providers: ProviderStatus[]): string {
  const status = providers.find((p) => p.id === provider)
  return status?.defaultModel || optionsForProvider(provider, providers)[0]?.id || PROVIDER_DEFAULTS[provider].defaultModel
}

function modelsFor(c: Connection, providers: ProviderStatus[]): ProviderModel[] {
  const base = c.catalog?.length ? c.catalog : optionsForProvider(c.provider, providers)
  const cur = c.model.trim()
  if (!cur) return base
  return base.some((m) => m.id === cur) ? base : [{ id: cur, name: cur }, ...base]
}

function modelLabel(c: Connection, providers: ProviderStatus[]): string {
  const cur = c.model.trim()
  if (!cur) return 'default'
  return modelsFor(c, providers).find((m) => m.id === cur)?.name ?? cur
}

function isInstalled(c: Connection, providers: ProviderStatus[]): boolean | undefined {
  if (!providers.length) return undefined
  if (c.command?.trim()) return true
  return providers.find((p) => p.id === c.provider)?.installed
}

export type AgentControlProps = {
  connections: Connection[]
  activeId: string
  providers: ProviderStatus[]
  onSelect: (id: string) => void
  onModelChange: (id: string, model: string) => void
  onSelectModel?: (id: string, model: string) => void
  onEffortChange: (id: string, effort: ThinkingLevel) => void
  onManage: () => void
}

type ModelEntry = {
  conn: Connection
  model: ProviderModel
  key: string
}

/**
 * Compact composer pill that opens a floating multi-pane model & thinking-level selector
 * (provider icon rail, searchable model list with shortcuts, and thinking-level column).
 */
export function ComposerAgentControls({
  connections,
  activeId,
  providers,
  onSelect,
  onModelChange,
  onSelectModel,
  onEffortChange,
  onManage,
}: AgentControlProps) {
  const active = connections.find((c) => c.id === activeId) ?? connections[0]
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<string>(() => active?.id ?? 'favorites')
  const [query, setQuery] = useState('')
  const [favorites, setFavorites] = useState<string[]>(loadFavorites)
  const [panelPos, setPanelPos] = useState<{ left: number; bottom?: number; top?: number; width: number }>({ left: 16, bottom: 64, width: 576 })

  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  const selectModel = useCallback(
    (connId: string, modelId: string) => {
      if (onSelectModel) {
        onSelectModel(connId, modelId)
      } else {
        onSelect(connId)
        onModelChange(connId, modelId)
      }
    },
    [onSelectModel, onSelect, onModelChange],
  )

  const toggleFavorite = useCallback((key: string) => {
    setFavorites((old) => {
      const next = old.includes(key) ? old.filter((k) => k !== key) : [...old, key]
      saveFavorites(next)
      return next
    })
  }, [])

  const updatePosition = useCallback(() => {
    const btn = triggerRef.current
    if (!btn) return
    const rect = btn.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const width = Math.min(610, vw - 24)
    const left = Math.max(12, Math.min(rect.right - width, vw - width - 12))
    const spaceAbove = rect.top - 12
    if (spaceAbove >= 250 || spaceAbove >= vh - rect.bottom) {
      setPanelPos({ left, bottom: vh - rect.top + 8, width })
    } else {
      setPanelPos({ left, top: rect.bottom + 8, width })
    }
  }, [])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()
  }, [open, updatePosition])

  useEffect(() => {
    if (!open) return
    setTab(active?.id ?? 'favorites')
    setQuery('')
    const focusTimer = requestAnimationFrame(() => searchRef.current?.focus())
    return () => cancelAnimationFrame(focusTimer)
  }, [open])

  // Keep tab valid if connections change while open.
  useEffect(() => {
    if (tab !== 'favorites' && !connections.some((c) => c.id === tab)) {
      setTab(active?.id ?? 'favorites')
    }
  }, [connections, tab, active?.id])

  const allEntries = useMemo<ModelEntry[]>(() => {
    const out: ModelEntry[] = []
    for (const c of connections) {
      const list = modelsFor(c, providers)
      if (!list.length) {
        out.push({ conn: c, model: { id: '', name: 'Default model', isDefault: true }, key: favKey(c.id, '') })
      } else {
        for (const m of list) {
          out.push({ conn: c, model: m, key: favKey(c.id, m.id) })
        }
      }
    }
    return out
  }, [connections, providers])

  const visibleEntries = useMemo<ModelEntry[]>(() => {
    const q = query.trim().toLowerCase()
    let base: ModelEntry[]
    if (q) {
      base = tab === 'favorites' ? allEntries : allEntries.filter((e) => e.conn.id === tab)
      const inTab = base.filter(
        (e) =>
          e.model.name.toLowerCase().includes(q) ||
          e.model.id.toLowerCase().includes(q) ||
          e.conn.name.toLowerCase().includes(q) ||
          PROVIDER_DEFAULTS[e.conn.provider].label.toLowerCase().includes(q),
      )
      if (inTab.length > 0 || tab === 'favorites') return inTab
      return allEntries.filter(
        (e) =>
          e.model.name.toLowerCase().includes(q) ||
          e.model.id.toLowerCase().includes(q) ||
          e.conn.name.toLowerCase().includes(q) ||
          PROVIDER_DEFAULTS[e.conn.provider].label.toLowerCase().includes(q),
      )
    }
    if (tab === 'favorites') {
      const starred = allEntries.filter((e) => favorites.includes(e.key))
      return starred.length > 0 ? starred : allEntries
    }
    return allEntries.filter((e) => e.conn.id === tab)
  }, [allEntries, favorites, query, tab])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
        return
      }
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
      if (mod && !e.altKey && !e.shiftKey && e.key >= '1' && e.key <= '9') {
        const idx = Number(e.key) - 1
        const entry = visibleEntries[idx]
        if (entry) {
          e.preventDefault()
          e.stopPropagation()
          selectModel(entry.conn.id, entry.model.id)
          setOpen(false)
        }
      }
    }
    const onReflow = () => updatePosition()
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onReflow)
    window.addEventListener('scroll', onReflow, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onReflow)
      window.removeEventListener('scroll', onReflow, true)
    }
  }, [open, visibleEntries, selectModel, updatePosition])

  if (!active) {
    return (
      <button type="button" className="composer-setup-btn" onClick={onManage}>
        <Plus size={13} /> Add provider…
      </button>
    )
  }

  const activeModels = modelsFor(active, providers)
  const selectedModelId = active.model || activeModels.find((m) => m.isDefault)?.id || activeModels[0]?.id || ''
  const selectedModelName = activeModels.find((m) => m.id === selectedModelId)?.name || active.model || active.name
  const triggerModelName = shortModelLabel(selectedModelName)
  const triggerEffort = effortShortLabel(active.provider, active.effort)
  const installed = isInstalled(active, providers)

  const inspectedConn = (tab !== 'favorites' ? connections.find((c) => c.id === tab) : undefined) ?? active
  const inspectedModels = modelsFor(inspectedConn, providers)
  const inspectedModelId = inspectedConn.model || inspectedModels.find((m) => m.isDefault)?.id || inspectedModels[0]?.id || ''
  const inspectedModelName = shortModelLabel(inspectedModels.find((m) => m.id === inspectedModelId)?.name || inspectedConn.name)
  const effortOpts = THINKING_OPTIONS[inspectedConn.provider]
  const inspectedEffort = inspectedConn.effort ?? ''
  const inspectedInstalled = isInstalled(inspectedConn, providers)

  const providerCounts: Record<ProviderKind, number> = { codex: 0, claude: 0 }
  for (const c of connections) providerCounts[c.provider]++

  const modKeyLabel = IS_MAC ? '⌘' : '⌃'

  return (
    <div className="composer-agent" aria-label="Agent controls">
      <button
        ref={triggerRef}
        type="button"
        className={`model-trigger${open ? ' open' : ''}`}
        aria-label="Model selector"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`${active.name} · ${selectedModelName}${triggerEffort ? ` · ${triggerEffort}` : ''}`}
        onClick={() => setOpen((o) => !o)}
      >
        <ProviderIcon provider={active.provider} size={15} />
        <span className="model-trigger-name">{triggerModelName}</span>
        {triggerEffort && <span className="model-trigger-effort">{triggerEffort}</span>}
        {installed === false && <span className="dot amber" title={`${PROVIDER_DEFAULTS[active.provider].label} CLI not found`} />}
      </button>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            className="model-panel"
            role="dialog"
            aria-label="Model selector"
            style={{
              left: panelPos.left,
              width: panelPos.width,
              ...(panelPos.bottom !== undefined ? { bottom: panelPos.bottom } : { top: panelPos.top }),
            }}
          >
            <div className="model-panel-body">
              <div className="model-rail" role="tablist" aria-label="Providers" aria-orientation="vertical">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'favorites'}
                  aria-label="Favorite models"
                  title="Favorites & all models"
                  className={`model-rail-item${tab === 'favorites' ? ' on' : ''}`}
                  onClick={() => setTab('favorites')}
                >
                  <Star size={17} fill={tab === 'favorites' || favorites.length > 0 ? 'currentColor' : 'none'} />
                </button>
                {connections.map((c) => {
                  const badge = connectionBadge(c, providerCounts[c.provider])
                  const on = tab === c.id
                  return (
                    <button
                      key={c.id}
                      type="button"
                      role="tab"
                      aria-selected={on}
                      aria-label={c.name}
                      title={c.name}
                      className={`model-rail-item${on ? ' on' : ''}`}
                      onClick={() => setTab(c.id)}
                    >
                      <ProviderIcon provider={c.provider} size={18} />
                      {badge && <span className="model-rail-badge">{badge}</span>}
                    </button>
                  )
                })}
              </div>

              <div className="model-list-col">
                <div className="model-search">
                  <Search size={14} className="model-search-icon" />
                  <input
                    ref={searchRef}
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search models..."
                    aria-label="Search models"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && visibleEntries.length > 0) {
                        e.preventDefault()
                        selectModel(visibleEntries[0].conn.id, visibleEntries[0].model.id)
                      }
                    }}
                  />
                </div>
                <div className="model-list" role="listbox" aria-label="Models">
                  {!visibleEntries.length && <div className="model-list-empty">No matching models</div>}
                  {visibleEntries.map((entry, i) => {
                    const isCurrent = entry.conn.id === active.id && (entry.model.id === selectedModelId || (!entry.model.id && !selectedModelId))
                    const isStarred = favorites.includes(entry.key)
                    const showConnTag = tab === 'favorites' && connections.length > 1
                    return (
                      <div key={entry.key} className={`model-row${isCurrent ? ' on' : ''}`}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={isCurrent}
                          className="model-row-main"
                          onClick={() => selectModel(entry.conn.id, entry.model.id)}
                        >
                          <ProviderIcon provider={entry.conn.provider} size={15} />
                          <span className="model-row-name">{entry.model.name}</span>
                          {showConnTag && <span className="model-row-conn">{entry.conn.name}</span>}
                          {isCurrent && <Check size={14} className="model-row-check" />}
                        </button>
                        <button
                          type="button"
                          className={`model-star-btn${isStarred ? ' starred' : ''}`}
                          aria-label={isStarred ? `Remove ${entry.model.name} from favorites` : `Favorite ${entry.model.name}`}
                          title={isStarred ? 'Remove from favorites' : 'Pin to favorites'}
                          onClick={(e) => {
                            e.stopPropagation()
                            toggleFavorite(entry.key)
                          }}
                        >
                          <Star size={12} fill={isStarred ? 'currentColor' : 'none'} />
                        </button>
                        {i < 9 && (
                          <kbd className="model-kbd" aria-hidden="true">
                            {modKeyLabel}
                            {i + 1}
                          </kbd>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>

              <div className="model-thinking-col">
                <div className="model-thinking-head">
                  <span>Thinking Level</span>
                  <span className="model-thinking-model" title={inspectedModelName}>
                    {inspectedModelName}
                  </span>
                </div>
                <div className="model-thinking-list" role="radiogroup" aria-label="Thinking level">
                  {effortOpts.map((opt) => {
                    const isOn = inspectedEffort === opt.id
                    const label = opt.id === 'xhigh' ? 'Extra' : opt.label
                    return (
                      <button
                        key={opt.id || 'default'}
                        type="button"
                        role="radio"
                        aria-checked={isOn}
                        className={`model-thinking-opt${isOn ? ' on' : ''}`}
                        onClick={() => onEffortChange(inspectedConn.id, opt.id)}
                      >
                        <span>{label}</span>
                        {isOn && <Check size={14} className="model-thinking-check" />}
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>

            <div className="model-panel-footer">
              <span className="model-footer-status">
                <i className={`dot ${inspectedInstalled === false ? 'amber' : 'green'}`} />
                <span>
                  {inspectedConn.name}
                  {inspectedInstalled === false ? ' · CLI not found' : ''}
                </span>
              </span>
              <button
                type="button"
                className="model-footer-btn"
                onClick={() => {
                  setOpen(false)
                  onManage()
                }}
              >
                <Settings2 size={13} />
                <span>Configure providers</span>
                <ChevronUp size={12} />
              </button>
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}

/** Bottom-left sidebar connection & model selector; kept for compatibility. */
export function ConnectionPanel({
  connections,
  activeId,
  providers,
  error,
  onSelect,
  onModelChange,
  onManage,
}: {
  connections: Connection[]
  activeId: string
  providers: ProviderStatus[]
  error?: string
  onSelect: (id: string) => void
  onModelChange: (id: string, model: string) => void
  onManage: () => void
}) {
  const active = connections.find((c) => c.id === activeId) ?? connections[0]
  if (!active) return <div className="connpanel"><button className="action secondary" onClick={onManage}><Plus size={14} />Add connection</button></div>
  const installed = isInstalled(active, providers)
  const models = modelsFor(active, providers)
  const dot = error ? 'red' : installed === false ? 'amber' : 'green'
  const statusTitle =
    error ||
    (installed === false
      ? `${PROVIDER_DEFAULTS[active.provider].label} CLI not found on PATH`
      : `${active.name} · ${modelLabel(active, providers)}`)

  const selectedModel = active.model || models.find((m) => m.isDefault)?.id || models[0]?.id || ''

  return (
    <div className="connpanel" aria-label="Agent connection">
      <div className="connhead">
        <span className="connstatus" title={statusTitle}>
          <i className={'dot ' + dot} />
          Agent
        </span>
        <span className="connheadactions">
          <button className="iconbtn" title="Add or manage connections" aria-label="Manage connections" onClick={onManage}>
            <Settings2 size={14} />
          </button>
        </span>
      </div>
      <select aria-label="Connection" value={active.id} onChange={(e) => onSelect(e.target.value)}>
        {connections.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
      <select aria-label="Model" value={selectedModel} onChange={(e) => onModelChange(active.id, e.target.value)}>
        {!models.length && (
          <option value="">Default model</option>
        )}
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
      </select>
      {error && (
        <p className="connerr" role="alert" title={error}>
          {error}
        </p>
      )}
    </div>
  )
}

/** Modal to inspect, switch, remove, or add Codex / Claude Code connections. */
export function ConnectionsModal({
  connections,
  activeId,
  providers,
  connecting,
  error,
  onSelect,
  onAdd,
  onRemove,
}: {
  connections: Connection[]
  activeId: string
  providers: ProviderStatus[]
  connecting: string
  error: string
  onSelect: (id: string) => void
  onAdd: (c: Connection) => void
  onRemove: (id: string) => void
}) {
  const [provider, setProvider] = useState<ProviderKind>('codex')
  const [name, setName] = useState('')
  const [model, setModel] = useState(() => defaultModelFor('codex', providers))
  const [modelDirty, setModelDirty] = useState(false)
  const [customModel, setCustomModel] = useState(false)
  const [command, setCommand] = useState('')

  useEffect(() => {
    if (!modelDirty) setModel(defaultModelFor(provider, providers))
  }, [provider, providers, modelDirty])

  function pickProvider(next: ProviderKind) {
    setProvider(next)
    setModelDirty(false)
    setCustomModel(false)
    setModel(defaultModelFor(next, providers))
  }

  function submit(e: React.FormEvent) {
    e.preventDefault()
    const trimmedModel = modelDirty ? model.trim() : ''
    const trimmedName = name.trim() || (trimmedModel ? `${PROVIDER_DEFAULTS[provider].label} (${trimmedModel})` : PROVIDER_DEFAULTS[provider].label)
    const conn: Connection = {
      id: crypto.randomUUID(),
      provider,
      name: trimmedName,
      model: trimmedModel,
      ...(command.trim() ? { command: command.trim() } : {}),
    }
    onAdd(conn)
  }

  if (connecting) return <p className="connection-progress" role="status">Connecting to {connecting}… Complete sign-in if prompted.</p>
  const presetModels = optionsForProvider(provider, providers)
  const useSelect = presetModels.length > 0 && !customModel

  return (
    <div className="connmodal">
      <div className="connlist" role="radiogroup" aria-label="Saved connections">
        {connections.map((c) => {
          const installed = isInstalled(c, providers)
          const active = c.id === activeId
          return (
            <div key={c.id} className={'connrow' + (active ? ' on' : '')}>
              <button type="button" role="radio" aria-checked={active} className="connrowbtn" onClick={() => onSelect(c.id)}>
                <i className={'dot ' + (installed === false ? 'amber' : 'green')} />
                <span className="connrowtext">
                  <strong>{c.name}</strong>
                  <small className="mono">
                    {PROVIDER_DEFAULTS[c.provider].label} · {modelLabel(c, providers)}
                    {c.command ? ` · ${c.command}` : ''}
                    {installed === false ? ' · CLI not found' : ''}
                  </small>
                </span>
              </button>
              <button type="button" className="iconbtn" aria-label={`Reconnect ${c.name}`} title={`Reconnect ${c.name}`} onClick={() => onAdd(c)}>
                <RefreshCw size={13} />
              </button>
              <button type="button" className="iconbtn" aria-label={`Remove ${c.name}`} title="Remove connection" onClick={() => onRemove(c.id)}>
                <Trash2 size={13} />
              </button>
            </div>
          )
        })}
      </div>

      <form className="connform" onSubmit={submit}>
        <div className="connhead">
          <h3>Add connection</h3>
        </div>
        <div className="seg" role="group" aria-label="Provider">
          {PROVIDERS.map((id) => (
            <button key={id} type="button" aria-pressed={provider === id} onClick={() => pickProvider(id)}>
              {PROVIDER_DEFAULTS[id].label}
            </button>
          ))}
        </div>
        <div className="connfields">
          <div>
            <label htmlFor="conn-name">Label</label>
            <input id="conn-name" value={name} placeholder={PROVIDER_DEFAULTS[provider].label} onChange={(e) => setName(e.target.value)} />
          </div>
          <div>
            <label htmlFor="conn-model">Model</label>
            {useSelect ? (
              <select
                id="conn-model"
                value={presetModels.some((m) => m.id === model) ? model : presetModels[0].id}
                onChange={(e) => {
                  if (e.target.value === CUSTOM_MODEL) {
                    setCustomModel(true)
                    setModelDirty(true)
                    setModel('')
                  } else {
                    setModelDirty(true)
                    setModel(e.target.value)
                  }
                }}
              >
                {presetModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
                <option value={CUSTOM_MODEL}>Custom model…</option>
              </select>
            ) : (
              <input
                id="conn-model"
                value={model}
                placeholder={defaultModelFor(provider, providers) || 'Default'}
                autoFocus={customModel}
                onChange={(e) => {
                  setModelDirty(true)
                  setModel(e.target.value)
                }}
              />
            )}
          </div>
        </div>
        <div>
          <label htmlFor="conn-cmd">CLI command (optional)</label>
          <input id="conn-cmd" className="mono" value={command} placeholder={provider} onChange={(e) => setCommand(e.target.value)} />
        </div>
        {error && <p className="connerr" role="alert">{error}</p>}
        <p className="connection-hint">{PROVIDER_DEFAULTS[provider].label} may open its sign-in page when you add this connection.</p>
        <button className="action" type="submit">
          Add connection <Plus size={14} />
        </button>
      </form>
    </div>
  )
}
