import React, { useEffect, useState } from 'react'
import { Plus, RefreshCw, Settings2, Trash2 } from 'lucide-react'
import { PROVIDER_DEFAULTS } from './model'
import type { Connection, ProviderKind } from './model'
import type { ProviderModel, ProviderStatus } from './live'

const PROVIDERS: ProviderKind[] = ['codex', 'claude', 'antigravity']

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
  const base = optionsForProvider(c.provider, providers)
  const cur = c.model.trim()
  if (!cur) return base
  return base.some((m) => m.id === cur) ? base : [{ id: cur, name: cur }, ...base]
}

function modelLabel(c: Connection, providers: ProviderStatus[]): string {
  const cur = c.model.trim()
  if (!cur) return 'default'
  return optionsForProvider(c.provider, providers).find((m) => m.id === cur)?.name ?? cur
}

function isInstalled(c: Connection, providers: ProviderStatus[]): boolean | undefined {
  if (!providers.length) return undefined
  if (c.command?.trim()) return true
  return providers.find((p) => p.id === c.provider)?.installed
}

/** Bottom-left sidebar connection & model selector; applies globally to every planner chat. */
export function ConnectionPanel({
  connections,
  activeId,
  providers,
  refreshing,
  error,
  onSelect,
  onModelChange,
  onRefresh,
  onManage,
}: {
  connections: Connection[]
  activeId: string
  providers: ProviderStatus[]
  refreshing?: boolean
  error?: string
  onSelect: (id: string) => void
  onModelChange: (id: string, model: string) => void
  onRefresh?: () => void
  onManage: () => void
}) {
  const active = connections.find((c) => c.id === activeId) ?? connections[0]
  if (!active) return null
  const installed = isInstalled(active, providers)
  const models = modelsFor(active, providers)
  const dot = error ? 'red' : installed === false ? 'amber' : 'green'
  const statusTitle =
    error ||
    (installed === false
      ? `${PROVIDER_DEFAULTS[active.provider].label} CLI not found on PATH`
      : `${active.name} · ${modelLabel(active, providers)}`)

  return (
    <div className="connpanel" aria-label="Agent connection">
      <div className="connhead">
        <span className="connstatus" title={statusTitle}>
          <i className={'dot ' + dot} />
          Agent
        </span>
        <span className="connheadactions">
          {onRefresh && (
            <button
              className="iconbtn"
              title="Refresh available models"
              aria-label="Refresh models"
              disabled={refreshing}
              onClick={onRefresh}
            >
              <RefreshCw size={13} className={refreshing ? 'spin' : undefined} />
            </button>
          )}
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
      <select aria-label="Model" value={active.model} onChange={(e) => onModelChange(active.id, e.target.value)}>
        {!models.length && (
          <option value="">{refreshing ? 'Loading models…' : 'Default model'}</option>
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

/** Modal to inspect, switch, remove, or add Codex / Claude Code / Google Antigravity connections. */
export function ConnectionsModal({
  connections,
  activeId,
  providers,
  refreshing,
  onSelect,
  onAdd,
  onRemove,
  onRefresh,
}: {
  connections: Connection[]
  activeId: string
  providers: ProviderStatus[]
  refreshing?: boolean
  onSelect: (id: string) => void
  onAdd: (c: Connection) => void
  onRemove: (id: string) => void
  onRefresh?: () => void
}) {
  const [provider, setProvider] = useState<ProviderKind>('codex')
  const [name, setName] = useState('')
  const [model, setModel] = useState(() => defaultModelFor('codex', providers))
  const [modelDirty, setModelDirty] = useState(false)
  const [command, setCommand] = useState('')

  useEffect(() => {
    if (!modelDirty) setModel(defaultModelFor(provider, providers))
  }, [provider, providers, modelDirty])

  function pickProvider(next: ProviderKind) {
    setProvider(next)
    setModelDirty(false)
    setModel(defaultModelFor(next, providers))
  }

  function submit(e: React.FormEvent) {
    e.preventDefault()
    const trimmedModel = model.trim() || defaultModelFor(provider, providers)
    const trimmedName = name.trim() || (trimmedModel ? `${PROVIDER_DEFAULTS[provider].label} (${trimmedModel})` : PROVIDER_DEFAULTS[provider].label)
    const conn: Connection = {
      id: crypto.randomUUID(),
      provider,
      name: trimmedName,
      model: trimmedModel,
      ...(command.trim() ? { command: command.trim() } : {}),
    }
    onAdd(conn)
    setName('')
    setCommand('')
    setModelDirty(false)
  }

  const presetModels = optionsForProvider(provider, providers)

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
              {connections.length > 1 && (
                <button type="button" className="iconbtn" aria-label={`Remove ${c.name}`} title="Remove connection" onClick={() => onRemove(c.id)}>
                  <Trash2 size={13} />
                </button>
              )}
            </div>
          )
        })}
      </div>

      <form className="connform" onSubmit={submit}>
        <div className="connhead">
          <h3>Add connection</h3>
          {onRefresh && (
            <button type="button" className="linkish" disabled={refreshing} onClick={onRefresh}>
              <RefreshCw size={12} className={refreshing ? 'spin' : undefined} />
              {refreshing ? 'Refreshing…' : 'Refresh models'}
            </button>
          )}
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
            <input
              id="conn-model"
              list="conn-models"
              value={model}
              placeholder={defaultModelFor(provider, providers) || 'Default'}
              onChange={(e) => {
                setModelDirty(true)
                setModel(e.target.value)
              }}
            />
            <datalist id="conn-models">
              {presetModels.map((m) => (
                <option key={m.id} value={m.id} label={m.name !== m.id ? m.name : undefined} />
              ))}
            </datalist>
          </div>
        </div>
        <div>
          <label htmlFor="conn-cmd">CLI command (optional)</label>
          <input id="conn-cmd" className="mono" value={command} placeholder={provider === 'antigravity' ? 'antigravity or gemini' : provider} onChange={(e) => setCommand(e.target.value)} />
        </div>
        <button className="action" type="submit">
          Add connection <Plus size={14} />
        </button>
      </form>
    </div>
  )
}
