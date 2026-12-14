import type { TraceItem } from './model.ts'

type Tool = Extract<TraceItem, { kind: 'tool' }>
export type TraceGroup = {
  label: string
  count: number
  busy: boolean
  failed: number
}
type ToolGroup = TraceGroup & { calls: { item: Tool; step: number }[] }
type ServerGroup = TraceGroup & { tools: Map<string, ToolGroup> }
export type TraceEntry = { kind: 'server'; group: ServerGroup } | { kind: 'item'; item: TraceItem }

function toolName(name: string) {
  // Claude uses mcp__server__tool. Codex stores server.tool. Some providers only supply a title.
  const match = /^mcp__(.+?)__(.+)$/.exec(name) ?? /^([\w-]+)\.([\w.-]+)$/.exec(name)
  return match ? { server: match[1], tool: match[2] } : { server: '', tool: name }
}

function addCall(group: TraceGroup, item: Tool) {
  group.count++
  if (item.status === 'pending' || item.status === 'running') group.busy = true
  if (item.status === 'failed' || item.status === 'declined' || item.exitCode) group.failed++
}

/** Group within one turn or subagent. Keep the first occurrence in place and number calls by their original step. */
export function groupTrace(items: TraceItem[]): TraceEntry[] {
  const entries: TraceEntry[] = []
  const servers = new Map<string, ServerGroup>()
  items.forEach((item, i) => {
    if (item.kind !== 'tool' || item.category !== 'mcp') {
      entries.push({ kind: 'item', item })
      return
    }
    const { server, tool } = toolName(item.name)
    let group = servers.get(server)
    if (!group) {
      group = { label: server, count: 0, busy: false, failed: 0, tools: new Map() }
      servers.set(server, group)
      entries.push({ kind: 'server', group })
    }
    let method = group.tools.get(tool)
    if (!method) {
      method = { label: tool, count: 0, busy: false, failed: 0, calls: [] }
      group.tools.set(tool, method)
    }
    addCall(group, item)
    addCall(method, item)
    method.calls.push({ item, step: i + 1 })
  })
  return entries
}
