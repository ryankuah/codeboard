// Agent connections (Codex / Claude Code CLIs) and the provider catalog reported by the main process.

export type ProviderKind = 'codex' | 'claude'

export type ThinkingLevel = '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const THINKING_OPTIONS: Record<ProviderKind, Array<{ id: ThinkingLevel; label: string }>> = {
  codex: [
    { id: '', label: 'Default' },
    { id: 'low', label: 'Low' },
    { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High' },
    { id: 'xhigh', label: 'Extra High' },
  ],
  claude: [
    { id: '', label: 'Default' },
    { id: 'low', label: 'Low' },
    { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High' },
    { id: 'max', label: 'Max' },
  ],
}

export type Connection = {
  id: string
  provider: ProviderKind
  name: string
  model: string
  effort?: ThinkingLevel
  command?: string
  catalog?: { id: string; name: string; isDefault?: boolean }[]
}

export const PROVIDER_DEFAULTS: Record<ProviderKind, { label: string; defaultModel: string; models: string[] }> = {
  codex: { label: 'Codex', defaultModel: '', models: [] },
  claude: { label: 'Claude Code', defaultModel: 'opus', models: ['opus', 'sonnet', 'haiku'] },
}

/** Filters out legacy un-added presets and removed providers. */
export function savedConnections(connections?: Connection[]): Connection[] {
  return Array.isArray(connections)
    ? connections.filter(c => Boolean(c) && c.provider in PROVIDER_DEFAULTS && c.id !== c.provider + '-default')
    : []
}

export function activeConnectionOf(ws: { connections: Connection[]; activeConnection: string }): Connection | undefined {
  return ws.connections.find(c => c.id === ws.activeConnection)
}

/** Upgrades empty or stale models on saved connections once live provider catalogs are discovered. */
export function reconcileConnections(
  connections: Connection[],
  providers: Array<{ id: ProviderKind; defaultModel: string; models: string[]; live?: boolean }>,
): Connection[] {
  let changed = false
  const next = connections.map((c) => {
    if (c.command?.trim()) return c
    const prov = providers.find((p) => p.id === c.provider)
    if (!prov || !prov.defaultModel) return c
    const cur = c.model.trim()
    const valid = cur !== '' && prov.models.includes(cur)
    if (!cur || (prov.live && prov.models.length > 0 && !valid)) {
      if (cur !== prov.defaultModel) {
        changed = true
        return { ...c, model: prov.defaultModel }
      }
    }
    return c
  })
  return changed ? next : connections
}

export type ProviderModel = {
  id: string
  name: string
  isDefault?: boolean
}

export type ProviderStatus = {
  id: ProviderKind
  label: string
  installed: boolean
  command: string
  defaultModel: string
  models: string[]
  modelOptions?: ProviderModel[]
  live?: boolean
}

export type DetectResult = {
  mode: 'live' | 'fake'
  providers: ProviderStatus[]
  lastConnection?: Connection | null
}

export type ShowMessage = { role: 'user' | 'assistant' | string; runId?: string; text: string }
export type Show = {
  thread: { threadId: string; status: string; latestRunId?: string | null; activeRunId?: string | null; runCount?: number; sessionId?: string }
  messages: ShowMessage[]
}
export type Started = { threadId: string; runId?: string }
