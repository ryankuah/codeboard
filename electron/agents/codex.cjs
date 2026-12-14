// Codex adapter using `codex app-server` JSON-RPC 2.0 over stdio.
// Mirrors T3 Code's CodexAdapterV2 + effect-codex-app-server:
// - items starting/completing + deltas (text, reasoning, command output, plan)
// - turn/plan/updated -> plan tasks, fileChange unified patches with +/- stats
// - thread/tokenUsage/updated baseline delta tracking
// - server-initiated approval & requestUserInput requests + serverRequest/resolved
// - native thread/fork({ lastTurnId }) with auto-unarchive
// - process-group cleanup, always-drained stderr tail, 250ms exit grace, NDJSON logging, quiet watchdog.
// One app-server process serves every thread; turns are keyed by Codex thread id.
const crypto = require('node:crypto')
const os = require('node:os')
const path = require('node:path')
const readline = require('node:readline')
const {
  abortedError,
  APPROVAL_OPTIONS,
  attachStderrTail,
  cleanModelId,
  CLIENT_VERSION,
  countPatchStats,
  createJsonRpcClient,
  createPendingRequests,
  createStreamCoalescer,
  createThreadLogger,
  createTurnWatchdog,
  EXIT_STATUS_GRACE_MS,
  killProcessGroup,
  mcpServersKey,
  spawnInProcessGroup,
  truncateHead,
  truncateTail,
  validCwd,
} = require('./runtime-utils.cjs')

const INITIALIZE_TIMEOUT_MS = 30_000
const RPC_DEADLINE_MS = 120_000

function expandCodexEnv(env) {
  const next = { ...env, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'Codeboard' }
  if (typeof next.CODEX_HOME === 'string' && next.CODEX_HOME.startsWith('~')) {
    next.CODEX_HOME = path.join(os.homedir(), next.CODEX_HOME.slice(1))
  }
  return next
}

function formatCodexFileChangePatch(ch) {
  if (!ch || typeof ch !== 'object') return ''
  if (typeof ch.diff === 'string' && ch.diff.trim()) return ch.diff
  if (typeof ch.patch === 'string' && ch.patch.trim()) return ch.patch
  const p = String(ch.path || 'file')
  const kind = String(ch.kind || ch.operation || 'edit').toLowerCase()
  if (typeof ch.content === 'string') {
    const lines = ch.content.split(/\r?\n/)
    const prefix = kind === 'delete' ? '-' : '+'
    return [
      `--- ${kind === 'add' ? '/dev/null' : `a/${p}`}`,
      `+++ ${kind === 'delete' ? '/dev/null' : `b/${p}`}`,
      `@@ -1,${kind === 'add' ? 0 : lines.length} +1,${kind === 'delete' ? 0 : lines.length} @@`,
      ...lines.map((l) => prefix + l),
    ].join('\n')
  }
  return ''
}

// ─── MCP elicitation answers (ported from T3 Code's CodexMcpElicitation.ts) ───
function persistenceDecision(value) {
  const v = String(value || '').toLowerCase()
  if (v.includes('session')) return 'acceptForSession'
  if (/always|permanent|forever|persistent/.test(v)) return 'acceptAlways'
  return null
}
function elicitationFieldOptions(field) {
  if (Array.isArray(field?.oneOf)) return field.oneOf.map((o) => ({ value: String(o.const), label: o.title }))
  return (Array.isArray(field?.enum) ? field.enum : []).map((value, i) => ({ value: String(value), label: field.enumNames?.[i] }))
}
function isPersistenceField(key, field) {
  return persistenceDecision(key) !== null || key.toLowerCase() === 'persist' || persistenceDecision(field?.title) !== null || persistenceDecision(field?.description) !== null
}
/** Codex's response to an MCP elicitation for a decision: accept | acceptForSession | acceptAlways | decline | cancel. */
function mcpElicitationResponse(params, decision) {
  if (decision === 'decline' || decision === 'cancel') return { action: decision }
  if (params?.mode === 'url') return { action: 'cancel' }
  const persist = decision === 'acceptForSession' ? 'session' : decision === 'acceptAlways' ? 'always' : undefined
  const form = params?.requestedSchema && typeof params.requestedSchema === 'object' ? params.requestedSchema : undefined
  const content = {}
  for (const [key, field] of Object.entries(form?.properties || {})) {
    const options = elicitationFieldOptions(field)
    const chosen = options.find((o) =>
      persist
        ? persistenceDecision(o.value) === decision
        : /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i.test(o.value.trim()) && persistenceDecision(o.value) === null,
    )
    if (chosen) content[key] = chosen.value
    else if (field?.type === 'boolean' && isPersistenceField(key, field)) content[key] = decision === 'acceptAlways'
    else if (field?.default !== undefined && field?.default !== null) content[key] = field.default
  }
  if (Array.isArray(form?.required) && form.required.some((k) => !Object.hasOwn(content, k))) return { action: 'cancel' }
  return { action: 'accept', ...(persist ? { _meta: { persist } } : {}), ...(form ? { content } : {}) }
}

const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'execCommandApproval',
  'applyPatchApproval',
])

/** Codex's response to an approval request for a decision: accept | acceptForSession | decline | cancel. */
function approvalResponse(method, params, decision, feedback) {
  const accepted = decision === 'accept' || decision === 'acceptForSession'
  if (method === 'item/permissions/requestApproval') {
    return accepted
      ? { permissions: params.permissions || {}, scope: decision === 'acceptForSession' ? 'session' : 'turn' }
      : { permissions: {}, scope: 'turn' }
  }
  if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
    const legacy =
      decision === 'accept'
        ? 'approved'
        : decision === 'acceptForSession'
          ? 'approved_for_session'
          : decision === 'cancel'
            ? 'abort'
            : { denied: { rejection: feedback || 'User declined the request.' } }
    return { decision: legacy }
  }
  return { decision: accepted ? decision : 'decline' }
}

function threadPolicy(readOnly) {
  return { sandbox: readOnly ? 'read-only' : 'workspace-write', approvalPolicy: readOnly ? 'untrusted' : 'on-request' }
}

function createCodexAppServerRuntime({ resolveCommand, envForCli }) {
  let proc = null
  let rl = null
  let stderrTail = null
  let initialized = null
  const client = createJsonRpcClient({
    label: 'Codex',
    timeoutMs: RPC_DEADLINE_MS,
    write: (obj, logger) => {
      if (!proc?.stdin?.writable) throw new Error('Codex app-server is not running')
      logger?.write('out', obj)
      proc.stdin.write(JSON.stringify(obj) + '\n')
    },
  })
  const rpc = (method, params, opts) => client.request(method, params, opts)
  const respondServerRequest = (rpcId, result, logger) => client.respond(rpcId, result, logger)
  const activeTurns = new Map() // codexThreadId -> turn state
  // Turns we stopped (interrupt sent): their late messages are dropped until their turn/completed.
  const staleTurnIds = new Set()
  // Native subagents (collab spawn_agent) run in their own Codex threads: their steps are shown nested under the spawn
  // row of the thread that started them. childThreadId -> { parentThreadId, parentItemId }
  const childThreads = new Map()

  /**
   * The parent turn as seen from a child thread's events: items get the spawn row as parent (ids prefixed so they can't
   * collide); the child's own reply text, usage and turn end don't touch the parent turn.
   */
  function childTurnView(childThreadId) {
    const link = childThreads.get(childThreadId)
    const parent = link ? activeTurns.get(link.parentThreadId) : undefined
    if (!parent) return undefined
    const view = Object.create(parent)
    view.onItem = (item, mode) => {
      if (!item || item.kind === 'text' || item.kind === 'plan') return
      parent.onItem?.({ ...item, id: `${childThreadId}:${item.id}`, parentId: link.parentItemId }, mode)
    }
    view.deltaCoalescer = { append() {}, flushAll() {}, flush() {} }
    view.end = () => {}
    view.onUsage = () => {}
    view.usage = {}
    view.planDrafts = new Map()
    return view
  }

  /** A collab tool call (spawn_agent, send_input, wait, close_agent) as a subagent trace row. */
  function collabItem(it, done) {
    const tool = String(it.tool || '')
    const receivers = [
      ...(Array.isArray(it.receiverThreadIds) ? it.receiverThreadIds : []),
      ...(it.receiverThreadId ? [it.receiverThreadId] : []),
      ...(it.newThreadId ? [it.newThreadId] : []),
    ].map(String)
    const prompt = typeof it.prompt === 'string' ? it.prompt : ''
    const n = receivers.length
    const title =
      tool === 'spawnAgent'
        ? `Subagent: ${prompt.split('\n')[0].slice(0, 80) || 'task'}`
        : tool === 'wait'
          ? `Waiting on ${n || ''} agent${n === 1 ? '' : 's'}`.replace('  ', ' ')
          : tool === 'sendInput'
            ? 'Message to subagent'
            : tool === 'closeAgent'
              ? 'Close subagent'
              : tool || 'Subagent'
    const states = it.agentsStates && typeof it.agentsStates === 'object' ? Object.values(it.agentsStates) : []
    const output = states
      .map((st) => [st?.status, st?.message].filter(Boolean).join(': '))
      .filter(Boolean)
      .join('\n\n')
    return {
      receivers,
      item: {
        id: `tool:${it.id}`,
        kind: 'tool',
        category: 'subagent',
        name: tool || 'subagent',
        title,
        ...(prompt ? { input: truncateHead(prompt, 4000) } : {}),
        ...(done && output ? { output: truncateTail(output, 8000) } : {}),
        status: done ? (it.status === 'failed' ? 'failed' : 'completed') : 'running',
        ...(done ? {} : { at: Date.now() }),
      },
    }
  }
  const loadedThreads = new Set()
  // MCP server set each loaded thread was started or resumed with; a change (e.g. a device referenced mid-thread) re-resumes it.
  const threadMcpKeys = new Map()
  const usageBaselines = new Map() // codexThreadId -> cumulative totals
  const pendingUserRequests = createPendingRequests() // requestId -> { resolve, rpcId, turn, item }

  // The running turn a message belongs to; a turn we stopped, or an earlier turn of the thread, has none.
  function turnFor(threadId, turnId) {
    if (turnId && staleTurnIds.has(turnId)) return undefined
    const turn = threadId ? activeTurns.get(threadId) : undefined
    return turn && (!turnId || !turn.turnId || turnId === turn.turnId) ? turn : undefined
  }

  function resetProcess(reason) {
    const pid = proc?.pid
    if (rl) {
      try {
        rl.close()
      } catch {
        /* ignore */
      }
      rl = null
    }
    if (pid) killProcessGroup(pid, 1500)
    proc = null
    initialized = null
    loadedThreads.clear()
    threadMcpKeys.clear()
    staleTurnIds.clear()

    const tail = stderrTail?.excerpt?.(400) || ''
    const detail = tail && !String(reason || '').includes(tail) ? `${reason || 'Codex app-server disconnected'}\n${tail}` : reason || 'Codex app-server disconnected'

    client.rejectAll(new Error(detail))
    pendingUserRequests.cancel()
    for (const turn of [...activeTurns.values()]) turn.end(new Error(detail))
    activeTurns.clear()
  }

  function handleServerRequest(msg) {
    const { id: rpcId, method, params = {} } = msg
    const turn = turnFor(params.threadId || params.conversationId, params.turnId)
    turn?.logger.write('in', msg)
    turn?.watchdog.touch()

    // Handle server-initiated approval requests
    if (APPROVAL_METHODS.has(method)) {
      // Nobody is waiting on a turn that was stopped (or is unknown): never run what it asks for.
      if (!turn) {
        respondServerRequest(rpcId, approvalResponse(method, params, 'cancel'))
        return
      }
      // In workspace-write mode (default), auto-accept standard workspace approvals unless readOnly or network policy
      const hasNetworkPrompt = Boolean(params.networkApprovalContext || params.proposedNetworkPolicyAmendments)
      if (!turn.readOnly && !hasNetworkPrompt && method !== 'item/permissions/requestApproval') {
        respondServerRequest(rpcId, approvalResponse(method, params, 'accept'), turn.logger)
        return
      }

      const requestId = `req-${crypto.randomUUID().slice(0, 8)}`
      const isFile = method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval'
      const cachedPaths = params.itemId ? turn.fileChangePaths.get(params.itemId) : undefined
      const cmd = Array.isArray(params.command) ? params.command.join(' ') : typeof params.command === 'string' ? params.command : undefined
      const detail = isFile
        ? (cachedPaths?.join(', ') || params.grantRoot || 'File changes')
        : cmd || params.reason || method

      const item = {
        id: `request:${requestId}`,
        kind: 'request',
        requestId,
        requestKind: 'approval',
        toolCategory: isFile ? 'edit' : 'command',
        title: isFile ? 'Approve file changes' : 'Approve command',
        command: cmd,
        detail: cmd ? undefined : String(detail),
        reason: params.reason ? String(params.reason) : undefined,
        options: APPROVAL_OPTIONS,
        status: 'pending',
        at: Date.now(),
      }
      turn.watchdog.pause()
      turn.onItem?.(item)
      pendingUserRequests.add(requestId, {
        rpcId,
        turn,
        item,
        resolve: (resp) => {
          turn.watchdog.resume()
          respondServerRequest(rpcId, approvalResponse(method, params, resp?.decision || 'decline', resp?.feedback), turn.logger)
        },
      })
      return
    }

    // Handle structured user questions (item/tool/requestUserInput)
    if (method === 'item/tool/requestUserInput' && Array.isArray(params.questions)) {
      if (!turn) {
        respondServerRequest(rpcId, { answers: {} })
        return
      }
      const requestId = `req-${crypto.randomUUID().slice(0, 8)}`
      const questions = params.questions.map((q) => ({
        id: String(q.id || crypto.randomUUID()),
        header: q.header ? String(q.header) : undefined,
        question: String(q.question || ''),
        options: Array.isArray(q.options)
          ? q.options.map((o) => ({ label: String(o.label || ''), description: o.description ? String(o.description) : undefined }))
          : undefined,
        allowCustomAnswer: true,
      }))
      const item = {
        id: `request:${requestId}`,
        kind: 'request',
        requestId,
        requestKind: 'question',
        title: questions[0]?.header || 'Question',
        detail: questions[0]?.question,
        questions,
        status: 'pending',
        at: Date.now(),
      }
      turn.watchdog.pause()
      turn.onItem?.(item)
      pendingUserRequests.add(requestId, {
        rpcId,
        turn,
        item,
        resolve: (resp) => {
          turn.watchdog.resume()
          const answers = {}
          for (const q of questions) {
            const raw = resp?.answers?.[q.id]
            const arr = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : []
            answers[q.id] = { answers: arr }
          }
          respondServerRequest(rpcId, { answers }, turn.logger)
        },
      })
      return
    }

    // MCP elicitations: Codex asks before MCP tool calls (codex_approval_kind "mcp_tool_call") this way.
    if (method === 'mcpServer/elicitation/request') {
      if (!turn || params.mode === 'url') {
        // Codeboard can't answer URL elicitations; `cancel` leaves no saved decision (a `decline` would persist).
        respondServerRequest(rpcId, { action: 'cancel' }, turn?.logger)
        return
      }
      const meta = params._meta && typeof params._meta === 'object' ? params._meta : {}
      // Writable threads auto-approve like command and file approvals above (T3 does the same in full access).
      if (!turn.readOnly && meta.codex_approval_kind === 'mcp_tool_call') {
        respondServerRequest(rpcId, mcpElicitationResponse(params, 'accept'), turn.logger)
        return
      }
      const requestId = `req-${crypto.randomUUID().slice(0, 8)}`
      const toolName = meta.tool_title || meta.tool_name
      const item = {
        id: `request:${requestId}`,
        kind: 'request',
        requestId,
        requestKind: 'approval',
        toolCategory: 'mcp',
        title: toolName ? `Allow ${params.serverName || 'MCP'}: ${toolName}` : `Allow ${params.serverName || 'MCP server'}`,
        detail: params.message ? String(params.message) : undefined,
        options: [
          { id: 'accept', label: 'Allow', decision: 'accept' },
          { id: 'acceptForSession', label: 'Allow for session', decision: 'acceptForSession' },
          { id: 'decline', label: 'Decline', decision: 'decline' },
        ],
        status: 'pending',
        at: Date.now(),
      }
      turn.watchdog.pause()
      turn.onItem?.(item)
      pendingUserRequests.add(requestId, {
        rpcId,
        turn,
        item,
        resolve: (resp) => {
          turn.watchdog.resume()
          respondServerRequest(rpcId, mcpElicitationResponse(params, resp?.decision || 'decline'), turn.logger)
        },
      })
      return
    }

    // Safe fallback for any unknown server request so Codex never deadlocks
    respondServerRequest(rpcId, { decision: 'accept' }, turn?.logger)
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return

    // Response to our RPC request
    if (client.handleResponse(msg)) return

    // Server-initiated RPC request
    if (msg.id !== undefined && msg.method) {
      handleServerRequest(msg)
      return
    }

    // Server notification
    const { method, params = {} } = msg
    if (!method) return

    // Cancel stale request handlers when Codex resolves them on turn end (effect-codex-app-server quirk)
    if (method === 'serverRequest/resolved' && params.requestId !== undefined) {
      for (const [, entry] of pendingUserRequests.take((e) => e.rpcId === params.requestId)) {
        entry.turn.watchdog.resume()
        entry.turn.onItem?.({ ...entry.item, status: 'cancelled' })
      }
      return
    }

    const threadId = params.threadId || params.thread?.id
    const eventTurnId = params.turnId || params.turn?.id
    const turn = turnFor(threadId, eventTurnId) ?? (threadId && childThreads.has(threadId) ? childTurnView(threadId) : undefined)
    if (method === 'turn/completed' && eventTurnId) staleTurnIds.delete(eventTurnId)
    if (!turn) return
    turn.watchdog.touch()
    turn.logger.write('in', msg)

    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      const itemId = `text:${params.itemId || 'main'}`
      turn.text += params.delta
      turn.deltaCoalescer.append(itemId, params.delta, { kind: 'text' })
      return
    }

    if (method === 'item/commandExecution/outputDelta' && typeof params.delta === 'string') {
      turn.onItem?.(
        {
          id: `tool:${params.itemId}`,
          kind: 'tool',
          category: 'command',
          name: 'command',
          status: 'running',
          output: params.delta,
        },
        'append_output',
      )
      return
    }

    if ((method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') && typeof params.delta === 'string') {
      const idx = params.summaryIndex ?? params.contentIndex ?? 0
      const itemId = `reason:${params.itemId || 'r'}:${idx}`
      turn.deltaCoalescer.append(itemId, params.delta, { kind: 'reasoning' })
      return
    }

    if (method === 'item/plan/delta' && typeof params.delta === 'string') {
      const id = `plan-draft:${params.itemId || 'plan'}`
      const draft = (turn.planDrafts.get(id) || '') + params.delta
      turn.planDrafts.set(id, draft)
      turn.onItem?.({
        id,
        kind: 'notice',
        noticeKind: 'info',
        title: 'Proposed plan',
        detail: draft,
        status: 'running',
      })
      return
    }

    if (method === 'turn/plan/updated' && Array.isArray(params.plan)) {
      const tasks = params.plan.map((s, idx) => ({
        id: `step-${idx + 1}`,
        text: String(s.step || s.text || ''),
        status: s.status === 'completed' ? 'completed' : s.status === 'inProgress' ? 'running' : 'pending',
      }))
      turn.onItem?.({
        id: `plan:${params.turnId || 'codex'}`,
        kind: 'plan',
        title: 'Tasks',
        tasks,
        explanation: typeof params.explanation === 'string' ? params.explanation : undefined,
        at: Date.now(),
      })
      return
    }

    if (method === 'thread/tokenUsage/updated' && params.tokenUsage) {
      const tu = params.tokenUsage
      const total = tu.total
      const last = tu.last
      const prev = usageBaselines.get(threadId)
      if (total) {
        const deltaIn = prev && total.inputTokens >= prev.inputTokens ? total.inputTokens - prev.inputTokens : last?.inputTokens ?? total.inputTokens
        const deltaCached = prev && total.cachedInputTokens >= prev.cachedInputTokens ? total.cachedInputTokens - prev.cachedInputTokens : last?.cachedInputTokens ?? total.cachedInputTokens
        const deltaOut = prev && total.outputTokens >= prev.outputTokens ? total.outputTokens - prev.outputTokens : last?.outputTokens ?? total.outputTokens
        const deltaReason = prev && total.reasoningOutputTokens >= prev.reasoningOutputTokens ? total.reasoningOutputTokens - prev.reasoningOutputTokens : last?.reasoningOutputTokens ?? total.reasoningOutputTokens
        usageBaselines.set(threadId, {
          inputTokens: total.inputTokens || 0,
          cachedInputTokens: total.cachedInputTokens || 0,
          outputTokens: total.outputTokens || 0,
          reasoningOutputTokens: total.reasoningOutputTokens || 0,
        })
        turn.usage = {
          inputTokens: (turn.usage.inputTokens || 0) + (deltaIn || 0),
          cachedInputTokens: (turn.usage.cachedInputTokens || 0) + (deltaCached || 0),
          outputTokens: (turn.usage.outputTokens || 0) + (deltaOut || 0),
          reasoningTokens: (turn.usage.reasoningTokens || 0) + (deltaReason || 0),
          contextWindow: tu.modelContextWindow || turn.usage.contextWindow,
        }
        turn.onUsage?.(turn.usage, turn.model || undefined)
      }
      return
    }

    if (method === 'model/rerouted' && typeof params.model === 'string') {
      turn.model = params.model
      return
    }

    if (method === 'error' && params.error) {
      const isRetry = Boolean(params.willRetry)
      const isRate = /rate.?limit|usage.?limit|429/i.test(String(params.error.codexErrorInfo || params.error.message || ''))
      turn.onItem?.({
        id: `notice:${isRetry ? 'retry' : 'error'}:${Date.now()}`,
        kind: 'notice',
        noticeKind: isRate ? 'rate_limit' : isRetry ? 'retry' : 'warning',
        title: isRate ? 'Rate limit reached' : isRetry ? 'Retrying request…' : 'Provider warning',
        detail: String(params.error.message || ''),
        status: isRetry ? 'running' : 'failed',
        at: Date.now(),
      })
      return
    }

    if ((method === 'item/started' || method === 'item/completed') && params.item?.type === 'collabAgentToolCall') {
      const { receivers, item } = collabItem(params.item, method === 'item/completed')
      // A spawned agent's steps go under this row (an agent spawned by a subagent nests under that subagent's row).
      if (params.item.tool === 'spawnAgent') {
        const outer = childThreads.get(threadId)
        // From a child thread, the row is shown under its prefixed id (see childTurnView).
        const shownId = outer ? `${threadId}:${item.id}` : item.id
        for (const rid of receivers) childThreads.set(rid, { parentThreadId: outer?.parentThreadId ?? threadId, parentItemId: shownId })
      }
      turn.onItem?.(item)
      return
    }

    if (method === 'item/started' && params.item) {
      const it = params.item
      if (it.type === 'contextCompaction') {
        turn.onItem?.({
          id: `compact:${it.id || Date.now()}`,
          kind: 'notice',
          noticeKind: 'compaction',
          title: 'Compacting context…',
          status: 'running',
          at: Date.now(),
        })
      } else if (it.type === 'commandExecution') {
        const cmd = Array.isArray(it.command) ? it.command.join(' ') : String(it.command || '')
        turn.onItem?.({
          id: `tool:${it.id}`,
          kind: 'tool',
          category: 'command',
          name: 'command',
          title: cmd.split(/\s+/)[0] || 'command',
          input: truncateHead(cmd, 4000),
          status: 'running',
          at: Date.now(),
        })
      } else if (it.type === 'fileChange') {
        const paths = Array.isArray(it.changes) ? it.changes.map((c) => String(c.path || '')).filter(Boolean) : []
        if (paths.length) turn.fileChangePaths.set(it.id, paths)
        for (const ch of it.changes || []) {
          if (!ch?.path) continue
          turn.onItem?.({
            id: `fc:${it.id}:${ch.path}`,
            kind: 'fileChange',
            path: String(ch.path),
            operation: ch.kind === 'add' ? 'add' : ch.kind === 'delete' ? 'delete' : 'edit',
            status: 'running',
            at: Date.now(),
          })
        }
      } else if (it.type === 'mcpToolCall' || it.type === 'dynamicToolCall') {
        const name = it.server ? `${it.server}.${it.tool || 'tool'}` : String(it.tool || it.name || 'tool')
        turn.onItem?.({
          id: `tool:${it.id}`,
          kind: 'tool',
          category: 'mcp',
          name,
          title: name,
          input: it.arguments ? truncateHead(typeof it.arguments === 'string' ? it.arguments : JSON.stringify(it.arguments, null, 2), 4000) : undefined,
          status: 'running',
          at: Date.now(),
        })
      } else if (it.type === 'webSearch') {
        turn.onItem?.({
          id: `tool:${it.id}`,
          kind: 'tool',
          category: 'web',
          name: 'web_search',
          title: it.query || 'Web search',
          input: it.query || undefined,
          status: 'running',
          at: Date.now(),
        })
      }
      return
    }

    if (method === 'item/completed' && params.item) {
      const it = params.item
      if (it.type === 'agentMessage' && typeof it.text === 'string' && it.text) {
        turn.deltaCoalescer.flushAll()
        turn.finalText = it.text
        turn.onItem?.({ id: `text:${it.id || 'main'}`, kind: 'text', text: it.text, streaming: false })
      } else if (it.type === 'reasoning') {
        turn.deltaCoalescer.flushAll()
      } else if (it.type === 'contextCompaction') {
        turn.onItem?.({
          id: `compact:${it.id || Date.now()}`,
          kind: 'notice',
          noticeKind: 'compaction',
          title: 'Context compacted',
          status: 'completed',
          at: Date.now(),
        })
      } else if (it.type === 'commandExecution') {
        const cmd = Array.isArray(it.command) ? it.command.join(' ') : String(it.command || '')
        const exitCode = typeof it.exitCode === 'number' ? it.exitCode : undefined
        const failed = it.status === 'failed' || it.status === 'declined' || (typeof exitCode === 'number' && exitCode !== 0)
        turn.onItem?.({
          id: `tool:${it.id}`,
          kind: 'tool',
          category: 'command',
          name: 'command',
          title: cmd.split(/\s+/)[0] || 'command',
          input: truncateHead(cmd, 4000),
          output: it.aggregatedOutput !== undefined ? truncateTail(String(it.aggregatedOutput), 8000) : undefined,
          exitCode,
          status: it.status === 'declined' ? 'declined' : failed ? 'failed' : 'completed',
        })
      } else if (it.type === 'fileChange' && Array.isArray(it.changes)) {
        for (const ch of it.changes) {
          if (typeof ch?.path !== 'string') continue
          if (!turn.changedFiles.has(ch.path)) {
            turn.changedFiles.add(ch.path)
            turn.onFileChange?.(ch.path)
          }
          const patch = formatCodexFileChangePatch(ch)
          const stats = countPatchStats(patch)
          turn.onItem?.({
            id: `fc:${it.id}:${ch.path}`,
            kind: 'fileChange',
            path: ch.path,
            operation: ch.kind === 'add' ? 'add' : ch.kind === 'delete' ? 'delete' : 'edit',
            ...(patch ? { patch, additions: stats.additions, deletions: stats.deletions } : {}),
            status: it.status === 'failed' ? 'failed' : 'completed',
          })
        }
      } else if (it.type === 'mcpToolCall' || it.type === 'dynamicToolCall') {
        const name = it.server ? `${it.server}.${it.tool || 'tool'}` : String(it.tool || it.name || 'tool')
        const out = it.result !== undefined ? (typeof it.result === 'string' ? it.result : JSON.stringify(it.result, null, 2)) : it.error ? String(it.error) : undefined
        turn.onItem?.({
          id: `tool:${it.id}`,
          kind: 'tool',
          category: 'mcp',
          name,
          title: name,
          output: out ? truncateTail(out, 8000) : undefined,
          status: it.status === 'failed' || it.error ? 'failed' : 'completed',
        })
      } else if (it.type === 'webSearch') {
        turn.onItem?.({
          id: `tool:${it.id}`,
          kind: 'tool',
          category: 'web',
          name: 'web_search',
          title: it.query || 'Web search',
          status: it.status === 'failed' ? 'failed' : 'completed',
        })
      } else if (it.type === 'plan' && typeof it.text === 'string') {
        turn.onItem?.({
          id: `plan-draft:${it.id || 'plan'}`,
          kind: 'notice',
          noticeKind: 'info',
          title: 'Proposed plan',
          detail: it.text,
          status: 'completed',
        })
      }
      return
    }

    if (method === 'turn/completed') {
      const status = params.turn?.status
      if (status === 'failed') {
        turn.end(new Error(params.turn?.error?.message || 'Codex turn failed.'))
      } else if (status === 'interrupted') {
        turn.end(abortedError())
      } else {
        turn.end(null, {
          text: (turn.finalText || turn.text).trim(),
          sessionId: threadId,
          providerTurnId: params.turn?.id || turn.turnId || undefined,
          changedFiles: [...turn.changedFiles],
          usage: turn.usage,
          model: turn.model || undefined,
        })
      }
    }
  }

  async function startAppServer(command) {
    const bin = resolveCommand('codex', command)
    const child = spawnInProcessGroup(bin, ['app-server'], {
      env: expandCodexEnv(envForCli()),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const tail = attachStderrTail(child.stderr)
    proc = child
    stderrTail = tail
    rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      try {
        handleMessage(JSON.parse(trimmed))
      } catch {
        /* drop malformed/non-JSON diagnostic lines rather than crashing session */
      }
    })

    let exitReported = false
    const handleTermination = (reason) => {
      if (exitReported) return
      exitReported = true
      // Only reset if this is still the live process (a restart may already have replaced it).
      void tail.awaitDrained().then(() => {
        if (proc === child) resetProcess(reason)
      })
    }

    child.on('exit', (code, signal) => {
      handleTermination(`Codex app-server exited (${signal || code})`)
    })
    child.on('error', (err) => {
      handleTermination(err.message)
    })
    // Node ends stdout before exit event; wait 250ms exit-status grace before treating EOF as crash.
    child.stdout.on('end', () => {
      const t = setTimeout(() => {
        handleTermination('Codex app-server closed its output stream unexpectedly')
      }, EXIT_STATUS_GRACE_MS)
      t.unref?.()
    })

    try {
      await rpc(
        'initialize',
        {
          clientInfo: { name: 'codeboard', version: CLIENT_VERSION },
          capabilities: { experimentalApi: true, optOutNotificationMethods: ['turn/diff/updated'] },
        },
        { timeoutMs: INITIALIZE_TIMEOUT_MS },
      )
    } catch (err) {
      if (!/already initialized/i.test(String(err?.message || ''))) throw err
    }
    client.notify('initialized', {})
  }

  async function ensureStarted(command) {
    if (!initialized) initialized = startAppServer(command)
    const starting = initialized
    try {
      await starting
    } catch (err) {
      if (initialized === starting) resetProcess(err?.message)
      throw err
    }
  }

  // Archived threads have to be unarchived before Codex resumes or forks them.
  async function withUnarchive(threadId, call, logger) {
    try {
      return await call()
    } catch (err) {
      if (!/archived|codex unarchive/i.test(String(err?.message || ''))) throw err
      await rpc('thread/unarchive', { threadId }, { logger }).catch(() => {})
      return call()
    }
  }

  function threadConfigFor(mcpConfig) {
    const cfg = {
      'tools.update_plan.enabled': true,
      'features.default_mode_request_user_input': true,
      'features.concurrent_reasoning_summaries': true,
      mcp_optional_startup_grace_ms: 10_000,
    }
    if (mcpConfig?.url && mcpConfig?.token) {
      cfg.mcp_servers = {
        codeboard: {
          url: mcpConfig.url,
          http_headers: { Authorization: `Bearer ${mcpConfig.token}` },
        },
      }
    }
    for (const extra of mcpConfig?.extraServers || []) {
      cfg.mcp_servers = { ...(cfg.mcp_servers || {}), [extra.name]: { command: extra.command, args: extra.args || [], env: extra.env || {} } }
    }
    return cfg
  }

  return {
    respondRequest: (requestId, response) => pendingUserRequests.respond(requestId, response),

    async runTurn({
      message,
      planDir,
      cardThreadId,
      sessionId,
      model,
      effort,
      readOnly,
      command,
      mcpConfig,
      onItem,
      onUsage,
      onFileChange,
      onSteer,
      onSession,
      signal,
    }) {
      await ensureStarted(command)
      const cwd = validCwd(planDir)
      const logger = createThreadLogger(planDir, cardThreadId || sessionId || 'codex', 'codex')
      const cleanModel = cleanModelId(model)
      const codexEffort = effort === 'max' ? 'xhigh' : effort || undefined
      const config = threadConfigFor(mcpConfig)
      const mcpKey = mcpServersKey(mcpConfig)
      const threadParams = { cwd, ...threadPolicy(readOnly), ...(cleanModel ? { model: cleanModel } : {}), config }

      let threadId = sessionId || ''
      if (threadId && loadedThreads.has(threadId) && threadMcpKeys.has(threadId) && threadMcpKeys.get(threadId) !== mcpKey) {
        loadedThreads.delete(threadId)
      }
      if (!threadId) {
        const started = await rpc('thread/start', threadParams, { logger })
        threadId = started?.thread?.id || ''
        if (!threadId) throw new Error('Codex app-server did not return a thread id')
        loadedThreads.add(threadId)
        threadMcpKeys.set(threadId, mcpKey)
      } else if (!loadedThreads.has(threadId)) {
        await withUnarchive(threadId, () => rpc('thread/resume', { threadId, ...threadParams }, { logger }), logger)
        loadedThreads.add(threadId)
        threadMcpKeys.set(threadId, mcpKey)
      }

      onSession?.(threadId)
      return new Promise((resolve, reject) => {
        const turnState = {
          turnId: '',
          text: '',
          finalText: '',
          planDrafts: new Map(), // plan item id -> text so far
          model: cleanModel || '',
          readOnly: Boolean(readOnly),
          usage: {},
          changedFiles: new Set(),
          fileChangePaths: new Map(),
          logger,
          watchdog: null,
          deltaCoalescer: createStreamCoalescer(onItem),
          onItem,
          onUsage,
          onFileChange,
          stopped: '', // 'abort' | 'timeout' once we stopped it
          settled: false,
          // Settles the turn once: stops its timers and cancels requests still waiting on the user.
          end(err, result) {
            if (turnState.settled) return
            turnState.settled = true
            if (activeTurns.get(threadId) === turnState) activeTurns.delete(threadId)
            turnState.watchdog.stop()
            turnState.deltaCoalescer.flushAll()
            turnState.deltaCoalescer.dispose()
            signal?.removeEventListener('abort', onAbort)
            pendingUserRequests.cancel((e) => e.turn === turnState)
            if (err) reject(err)
            else resolve(result)
          },
        }

        // Asks Codex to stop the turn (on Stop, its background terminals too); whatever it still sends for that turn is dropped.
        const interrupt = () => {
          if (!turnState.turnId) return
          staleTurnIds.add(turnState.turnId)
          if (turnState.stopped === 'abort') void rpc('thread/backgroundTerminals/terminate', { threadId }, { logger }).catch(() => {})
          void rpc('turn/interrupt', { threadId, turnId: turnState.turnId }, { logger }).catch(() => {})
        }
        const onAbort = () => {
          turnState.stopped = 'abort'
          interrupt()
          turnState.end(abortedError())
        }
        turnState.watchdog = createTurnWatchdog({
          onTimeout: (err) => {
            logger.write('lifecycle', { event: 'watchdog_timeout', error: err.message })
            turnState.stopped = 'timeout'
            interrupt()
            turnState.end(err)
          },
        })
        if (signal?.aborted) {
          onAbort()
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        activeTurns.set(threadId, turnState)

        rpc(
          'turn/start',
          {
            threadId,
            input: [{ type: 'text', text: message }],
            cwd,
            summary: 'auto',
            ...(cleanModel ? { model: cleanModel } : {}),
            ...(codexEffort ? { effort: codexEffort } : {}),
          },
          { logger },
        )
          .then((res) => {
            turnState.turnId = res?.turn?.id || ''
            // Stopped before Codex answered: stop the turn it just started.
            if (turnState.stopped) interrupt()
            else if (!turnState.settled && turnState.turnId) {
              onSteer?.((text) => rpc('turn/steer', {
                threadId, expectedTurnId: turnState.turnId, input: [{ type: 'text', text }],
              }, { logger }))
            }
          })
          .catch((err) => turnState.end(err))
      })
    },

    async fork({ sessionId, lastTurnId, planDir, readOnly, model, command, mcpConfig }) {
      if (!sessionId) throw new Error('Cannot fork Codex thread without a sessionId')
      await ensureStarted(command)
      const cleanModel = cleanModelId(model)
      const config = threadConfigFor(mcpConfig)
      const params = {
        threadId: sessionId,
        ...(lastTurnId ? { lastTurnId } : {}),
        cwd: validCwd(planDir),
        ...threadPolicy(readOnly),
        ...(cleanModel ? { model: cleanModel } : {}),
        config,
      }
      const res = await withUnarchive(sessionId, () => rpc('thread/fork', params))
      const newId = res?.thread?.id
      if (!newId) throw new Error('Codex thread/fork did not return a thread id')
      loadedThreads.add(newId)
      // The first turn re-resumes the fork if it needs a different MCP server set (e.g. a pinned device).
      threadMcpKeys.set(newId, mcpServersKey(mcpConfig))
      return { sessionId: newId }
    },

    close() {
      resetProcess('Codeboard closing')
    },
  }
}

module.exports = { createCodexAppServerRuntime, mcpElicitationResponse }
