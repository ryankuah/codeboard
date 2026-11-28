import React, { useState } from 'react'
import { Plus, Settings2, Trash2 } from 'lucide-react'
import { PROVIDER_DEFAULTS } from './model'
import type { Connection, ProviderKind } from './model'
import type { ProviderStatus } from './live'

const PROVIDERS: ProviderKind[] = ['codex', 'claude', 'antigravity']

function modelsFor(c: Connection, providers: ProviderStatus[]): string[] {
  const base = providers.find((p) => p.id === c.provider)?.models ?? PROVIDER_DEFAULTS[c.provider].models
  return base.includes(c.model) ? base : [c.model, ...base]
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
  if (!active) return null
  const installed = isInstalled(active, providers)
  const models = modelsFor(active, providers)
  const dot = error ? 'red' : installed === false ? 'amber' : 'green'
  const statusTitle = error || (installed === false ? `${PROVIDER_DEFAULTS[active.provider].label} CLI not found on PATH` : `${active.name} · ${active.model}`)

  return (
    <div className="connpanel" aria-label="Agent connection">
      <div className="connhead">
        <span className="connstatus" title={statusTitle}>
          <i className={'dot ' + dot} />
          Agent
        </span>
        <button className="iconbtn" title="Add or manage connections" aria-label="Manage connections" onClick={onManage}>
          <Settings2 size={14} />
        </button>
      </div>
      <select aria-label="Connection" value={active.id} onChange={(e) => onSelect(e.target.value)}>
        {connections.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
      <select aria-label="Model" value={active.model} onChange={(e) => onModelChange(active.id, e.target.value)}>
        {models.map((m) => (
          <option key={m} value={m}>
            {m}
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
  onSelect,
  onAdd,
  onRemove,
}: {
  connections: Connection[]
  activeId: string
  providers: ProviderStatus[]
  onSelect: (id: string) => void
  onAdd: (c: Connection) => void
  onRemove: (id: string) => void
}) {
  const [provider, setProvider] = useState<ProviderKind>('codex')
  const [name, setName] = useState('')
  const [model, setModel] = useState(PROVIDER_DEFAULTS.codex.defaultModel)
  const [command, setCommand] = useState('')

  function pickProvider(next: ProviderKind) {
    setProvider(next)
    setModel(PROVIDER_DEFAULTS[next].defaultModel)
  }

  function submit(e: React.FormEvent) {
    e.preventDefault()
    const trimmedModel = model.trim() || PROVIDER_DEFAULTS[provider].defaultModel
    const trimmedName = name.trim() || `${PROVIDER_DEFAULTS[provider].label} (${trimmedModel})`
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
  }

  const presetModels = providers.find((p) => p.id === provider)?.models ?? PROVIDER_DEFAULTS[provider].models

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
                    {PROVIDER_DEFAULTS[c.provider].label} · {c.model}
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
        <h3>Add connection</h3>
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
            <input id="conn-model" list="conn-models" value={model} onChange={(e) => setModel(e.target.value)} />
            <datalist id="conn-models">
              {presetModels.map((m) => (
                <option key={m} value={m} />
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
